import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LobbyOptions, LobbySession } from '../src/room';
import { GameController } from '../src/controller';
import { receivePhoto } from '../src/transfer';

const jpeg = new Blob([new Uint8Array([255,216,255,1,2,3,4])],{type:'image/jpeg'});
const flush = async()=>{for(let i=0;i<80;i++)await Promise.resolve();};
/** Models separate devices, including the RTC channel's Uint8Array receive type. */
function network() {
  const nodes:{options:LobbyOptions;session:LobbySession;active:Set<string>}[]=[];
  let dropPhotoAck=false;let blockHostPhotos=false;
  const session=(options:LobbyOptions):LobbySession=>{
    const id=`device-${nodes.length}`;const active=new Set<string>();
    const control={onRequest:null,onReceiveProgress:null,request:async(data:string,{target}: {target:string})=>{
      const peer=nodes.find(n=>n.session.selfId===target);
      if(!peer||!active.has(target))throw new Error('disconnected');
      return await peer.session.control.onRequest!(data,{peerId:id,signal:new AbortController().signal});
    }};
    const photo={onRequest:null,onReceiveProgress:null,request:async(data:Uint8Array,opts:{target:string;metadata:unknown;onProgress?:(n:number)=>void})=>{
      const peer=nodes.find(n=>n.session.selfId===opts.target);
      if(!peer||!active.has(opts.target))throw new Error('disconnected');
      if(blockHostPhotos&&id==='device-0')throw new Error('blocked image route');
      opts.onProgress?.(.5);
      const ack=await peer.session.photo.onRequest!(Uint8Array.from(data),{peerId:id,metadata:opts.metadata as never,signal:new AbortController().signal});
      if(dropPhotoAck){dropPhotoAck=false;throw new Error('response lost');}
      return ack;
    }};
    const room={onPeerJoin:null,onPeerLeave:null,getPeers:()=>Object.fromEntries([...active].map(peer=>[peer,{close:()=>disconnect(id,peer)}])),leave:async()=>{for(const peer of [...active])disconnect(id,peer);}};
    const result={selfId:id,control,photo,room,relayCount:()=>2} as unknown as LobbySession;
    nodes.push({options,session:result,active});
    if(options.role!=='HOST')queueMicrotask(()=>{
      const host=nodes.find(n=>n.options.role==='HOST'&&n.options.code===options.code);if(!host)return;
      void (async()=>{
        await options.authorize?.(host.session.selfId,{version:5,role:'HOST'});
        options.onStage?.('approval',host.session.selfId);
        await host.options.authorize?.(id,{version:5,role:options.role,name:options.name});
        active.add(host.session.selfId);host.active.add(id);
        host.session.room.onPeerJoin?.(id);result.room.onPeerJoin?.(host.session.selfId);
      })().catch(()=>options.onJoinError?.(host.session.selfId,'Der Host hat die Anfrage abgelehnt.'));
    });
    return result;
  };
  const disconnect=(a:string,b:string)=>{
    const left=nodes.find(n=>n.session.selfId===a)!,right=nodes.find(n=>n.session.selfId===b)!;
    left.active.delete(b);right.active.delete(a);left.session.room.onPeerLeave?.(b);right.session.room.onPeerLeave?.(a);
  };
  const reconnect=(a:string,b:string)=>{const left=nodes.find(n=>n.session.selfId===a)!,right=nodes.find(n=>n.session.selfId===b)!;left.active.add(b);right.active.add(a);left.session.room.onPeerJoin?.(b);right.session.room.onPeerJoin?.(a);};
  return {session,nodes,reconnect,blockHostPhotos:(v:boolean)=>{blockHostPhotos=v;},loseAck:()=>{dropPhotoAck=true;},disconnect};
}
async function submit(controller:GameController,file:File) {
  const id=await controller.preparePhoto(file);
  if(id)await controller.confirmPhoto(id);
}
const controllers:GameController[]=[];
function create(net:ReturnType<typeof network>, process:(file:File)=>Promise<Blob>=async()=>jpeg){const c=new GameController({session:net.session,process,receive:(data,meta)=>receivePhoto(data,meta,async()=>{}),sound:()=>{}});controllers.push(c);return c;}
beforeEach(()=>vi.useFakeTimers());
afterEach(()=>{controllers.splice(0).forEach(c=>c.leave());vi.useRealTimers();vi.restoreAllMocks();});
it('wiederholt eine fehlgeschlagene Host-Erstellung mit demselben Namen und Modus',async()=>{
  const net=network();
  const session=vi.fn().mockRejectedValueOnce(new Error('Schutzpause')).mockImplementation(net.session);
  const host=new GameController({session,sound:()=>{}});controllers.push(host);
  await host.create('Test','REMOTE');
  expect(host.snapshot().error).toBe('Schutzpause');expect(host.snapshot().role).toBeNull();
  await host.retry();
  expect(session).toHaveBeenCalledTimes(2);
  expect(host.snapshot().game?.players[0].name).toBe('Test');
  expect(host.snapshot().game?.mode).toBe('REMOTE');expect(host.snapshot().busy).toBe(false);
  expect(host.snapshot().error).toBe('');
});
async function pair(mode:'PARTY'|'REMOTE'='REMOTE', process?:(file:File)=>Promise<Blob>) {
  const net=network(),host=create(net),guest=create(net,process);await host.create('Host',mode);
  const join=guest.join('Gast',host.snapshot().roomCode);await flush();
  expect(guest.snapshot().stage).toBe('approval');expect(host.snapshot().game?.players).toHaveLength(1);expect(guest.snapshot().game).toBeNull();
  host.approve(host.snapshot().requests[0].id,true);await join;await flush();
  return {host,guest,net};
}
describe('Mehrgeräte-Spielablauf mit Empfangsbestätigungen',()=>{
  it('wartet bei blockierten Remote-Fotos und öffnet Voting erst nach bestätigtem Empfang',async()=>{
    vi.spyOn(Math,'random').mockReturnValue(0);
    const {host,guest,net}=await pair();host.begin(['classic']);await vi.advanceTimersByTimeAsync(7500);
    await submit(guest,new File(['x'],'guest.jpg',{type:'image/jpeg'}));await submit(host,new File(['x'],'host.jpg',{type:'image/jpeg'}));
    net.blockHostPhotos(true);await host.advanceReveal();await flush();
    expect(host.snapshot().game?.revealIndex).toBe(0);expect(Object.keys(guest.snapshot().images)).toEqual([host.snapshot().game!.photos.find(p=>p.ownerId==='device-1')!.id]);
    await host.advanceReveal();expect(host.snapshot().game?.revealIndex).toBe(0);expect(host.snapshot().game?.phase).toBe('reveal');
    await guest.vote(host.snapshot().game!.photos[0].id);expect(host.snapshot().game?.votes).toEqual({});
    net.blockHostPhotos(false);await host.advanceReveal();await flush();expect(host.snapshot().game?.revealIndex).toBe(1);
    expect(Object.keys(guest.snapshot().images)).toHaveLength(2);
    await host.advanceReveal();expect(host.snapshot().game?.phase).toBe('vote');
  });
  it('verweigert fremde Fotos und Reaktionen und sendet Entfernten keine späteren Bilder',async()=>{
    const {host,guest,net}=await pair();host.begin(['classic']);await vi.advanceTimersByTimeAsync(7500);
    const roundId=host.snapshot().game!.roundId;
    await expect(net.nodes[0].session.photo.onRequest!(new Uint8Array([255,216,255,1,2,3,4]),{peerId:'stranger',metadata:{version:2,id:'foreign',roundId,bytes:7,mime:'image/jpeg'},signal:new AbortController().signal})).rejects.toThrow('Nicht freigegeben');
    await submit(guest,new File(['x'],'guest.jpg',{type:'image/jpeg'}));await submit(host,new File(['x'],'host.jpg',{type:'image/jpeg'}));
    await expect(net.nodes[0].session.control.onRequest!(JSON.stringify({type:'reaction',emoji:'😂',roundId}),{peerId:'stranger',signal:new AbortController().signal})).rejects.toThrow('Nicht freigegeben');
    await expect(net.nodes[1].session.photo.onRequest!(new Uint8Array([255,216,255,1,2,3,4]),{peerId:'device-0',metadata:{version:2,id:host.snapshot().game!.photos[0].id,roundId,bytes:7,mime:'image/jpeg'},signal:new AbortController().signal})).rejects.toThrow('nicht erwartet');
    const own=Object.keys(guest.snapshot().images);host.remove('device-1');await host.advanceReveal();expect(Object.keys(guest.snapshot().images)).toEqual(own);
    await expect(net.nodes[0].session.control.onRequest!('{"type":"ready"}',{peerId:'device-1',signal:new AbortController().signal})).rejects.toThrow('Nicht freigegeben');
  });
  it('teilt Reaktionen in der Lobby-Show, limitiert Spam und entfernt sie beim Verlassen',async()=>{
    const {host,guest,net}=await pair();host.begin(['classic']);await vi.advanceTimersByTimeAsync(7500);
    await guest.react('😂');expect(host.snapshot().reaction).toBeNull();
    await submit(guest,new File(['x'],'guest.jpg',{type:'image/jpeg'}));await submit(host,new File(['x'],'host.jpg',{type:'image/jpeg'}));
    await flush();await guest.react('😂');await flush();expect(host.snapshot().reaction?.emoji).toBe('😂');expect(guest.snapshot().reaction?.emoji).toBe('😂');
    await guest.react('💀');expect(host.snapshot().reaction?.emoji).toBe('😂');
    await expect(net.nodes[0].session.control.onRequest!(JSON.stringify({type:'reaction',emoji:'😂',roundId:'another-round'}),{peerId:'device-1',signal:new AbortController().signal})).rejects.toThrow('aktuellen Show');
    host.leave();guest.leave();await vi.advanceTimersByTimeAsync(2000);expect(host.snapshot().reaction).toBeNull();expect(guest.snapshot().reaction).toBeNull();
  });
  it('gibt einer anderen Lobby auch nach dem Timeout keinen Spielstand',async()=>{
    const net=network(),host=create(net),guest=create(net);await host.create('Host','PARTY');
    const other=host.snapshot().roomCode==='ABCDEFGH23'?'ABCDEFGH24':'ABCDEFGH23';
    const joining=guest.join('Fremder',other);await vi.advanceTimersByTimeAsync(90000);await joining;
    expect(host.snapshot().requests).toEqual([]);expect(guest.snapshot().game).toBeNull();expect(guest.snapshot().images).toEqual({});
  });
  it.each(['PARTY','REMOTE'] as const)('spielt eine vollständige %s-Runde, Countdown, Punkte und Cleanup',async mode=>{
    vi.spyOn(Math,'random').mockReturnValue(0);
    const {host,guest}=await pair(mode);
    host.begin(['roast']);await flush();expect(guest.snapshot().countdown).toBe(3);
    await vi.advanceTimersByTimeAsync(7500);await flush();
    expect(guest.snapshot().game?.phase).toBe('submit');
    await submit(guest,new File(['original'],'photo.jpg',{type:'image/jpeg'}));await flush();
    expect(host.snapshot().game?.photos).toHaveLength(1);expect(guest.snapshot().progress).toBe(100);
    await submit(host,new File(['original'],'photo.jpg',{type:'image/jpeg'}));await flush();
    expect(guest.snapshot().game?.phase).toBe('reveal');
    expect(Object.keys(guest.snapshot().images)).toHaveLength(1);expect(host.snapshot().game?.revealIndex).toBe(-1);
    await host.advanceReveal();await flush();expect(guest.snapshot().game?.revealIndex).toBe(0);
    expect(Object.keys(guest.snapshot().images)).toHaveLength(mode==='REMOTE'?2:1);
    await host.advanceReveal();await flush();expect(guest.snapshot().game?.revealIndex).toBe(1);
    await host.advanceReveal();await flush();expect(guest.snapshot().game?.phase).toBe('vote');
    expect(Object.keys(guest.snapshot().images)).toHaveLength(mode==='REMOTE'?2:1);
    const photos=host.snapshot().game!.photos;
    await host.vote(photos.find(p=>p.ownerId!=='host')!.id);
    await guest.vote(photos.find(p=>p.ownerId==='host')!.id);await flush();
    expect(host.snapshot().game?.phase).toBe('result');expect(guest.snapshot().game?.phase).toBe('result');
    expect(host.snapshot().game!.players.reduce((s,p)=>s+p.score,0)).toBe(3);
    expect(host.snapshot().images).toEqual({});expect(guest.snapshot().images).toEqual({});
    host.begin(['classic']);await vi.advanceTimersByTimeAsync(7500);expect(guest.snapshot().game?.round).toBe(2);
  });
  it('wiederholt bei verlorener Foto-Bestätigung ohne doppelte Einreichung',async()=>{
    const {host,guest,net}=await pair();host.begin(['classic']);await vi.advanceTimersByTimeAsync(7500);
    net.loseAck();await submit(guest,new File(['x'],'test.jpg',{type:'image/jpeg'}));await flush();
    expect(host.snapshot().game?.photos).toHaveLength(1);expect(guest.snapshot().progress).toBe(100);expect(guest.snapshot().error).toBe('');
  });
  it('lehnt Fremde ab, bevor sie einen Spielstand oder Fotos erhalten',async()=>{
    const net=network(),host=create(net),guest=create(net);await host.create('Host','REMOTE');
    const joining=guest.join('Fremder',host.snapshot().roomCode);await flush();
    const id=host.snapshot().requests[0].id;host.approve(id,false);await joining;
    expect(guest.snapshot().game).toBeNull();expect(guest.snapshot().error).toContain('abgelehnt');expect(host.snapshot().game?.players).toHaveLength(1);
    await expect(net.nodes[0].session.control.onRequest!('{"type":"ready"}',{peerId:id,signal:new AbortController().signal})).rejects.toThrow('Nicht freigegeben');
  });
  it('räumt abgebrochene Beitritte auf und entfernt die Suchmeldung',async()=>{
    const net=network(),guest=create(net);const pending=guest.join('Gast','ABCDEFGH23');await flush();
    guest.leave();await pending;expect(guest.snapshot().busy).toBe(false);expect(guest.snapshot().status).toBe('');expect(guest.snapshot().role).toBeNull();
  });
  it('beendet nicht gefundene Lobbys nach einem messbaren Timeout',async()=>{
    const guest=create(network());const pending=guest.join('Gast','ABCDEFGH23');await vi.advanceTimersByTimeAsync(90000);await pending;
    expect(guest.snapshot().stage).toBe('error');expect(guest.snapshot().status).toBe('');expect(guest.snapshot().error).toContain('Lobby nicht gefunden');
  });
  it('speichert keine nach dem Verlassen fertig verarbeiteten Fotos',async()=>{
    const net=network();let done!:(blob:Blob)=>void;
    const host=create(net,()=>new Promise(resolve=>{done=resolve;})),guest=create(net);await host.create('Host','REMOTE');
    const pending=guest.join('Gast',host.snapshot().roomCode);await flush();host.approve(host.snapshot().requests[0].id,true);await pending;
    host.begin(['classic']);await vi.advanceTimersByTimeAsync(7500);
    const pendingSubmit=submit(host,new File(['x'],'x.jpg',{type:'image/jpeg'}));host.leave();done(jpeg);await pendingSubmit;
    expect(host.snapshot().images).toEqual({});expect(host.snapshot().game).toBeNull();
  });
});

it('Display wird separat bestätigt, erhält vor Reveal keine Fotos und kann weder voten noch einreichen',async()=>{
 const {host,guest,net}=await pair('PARTY');const display=create(net);
 const joining=display.join('Fernseher',host.snapshot().roomCode,'DISPLAY');await flush();
 expect(host.snapshot().requests[0].role).toBe('DISPLAY');expect(display.snapshot().game).toBeNull();
 host.approve(host.snapshot().requests[0].id,true);await joining;await flush();expect(host.snapshot().game?.players).toHaveLength(2);expect(display.snapshot().game?.players).toHaveLength(2);
 host.begin(['classic']);await vi.advanceTimersByTimeAsync(7500);
 await submit(display,new File(['x'],'display.jpg',{type:'image/jpeg'}));expect(host.snapshot().game?.photos).toHaveLength(0);
 const roundId=host.snapshot().game!.roundId;
 await expect(net.nodes[0].session.photo.onRequest!(new Uint8Array([255,216,255,1,2,3,4]),{peerId:'device-2',metadata:{version:2,id:'x',roundId,bytes:7,mime:'image/jpeg'},signal:new AbortController().signal})).rejects.toThrow('Nicht freigegeben');
 await submit(guest,new File(['x'],'guest.jpg',{type:'image/jpeg'}));expect(display.snapshot().game?.photos).toEqual([]);expect(display.snapshot().images).toEqual({});
 await submit(host,new File(['x'],'host.jpg',{type:'image/jpeg'}));expect(display.snapshot().images).toEqual({});
 await host.advanceReveal();await flush();expect(Object.keys(display.snapshot().images)).toHaveLength(1);expect(display.snapshot().game?.photos).toHaveLength(1);expect(Object.keys(guest.snapshot().images)).toHaveLength(1);
 await host.advanceReveal();await host.advanceReveal();await flush();expect(display.snapshot().game?.phase).toBe('vote');
 const photoId=host.snapshot().game!.photos[0].id;
 await expect(net.nodes[0].session.control.onRequest!(JSON.stringify({type:'vote',roundId,photoId}),{peerId:'device-2',signal:new AbortController().signal})).rejects.toThrow('Display');
 await host.vote(host.snapshot().game!.photos.find(p=>p.ownerId!=='host')!.id);await guest.vote(host.snapshot().game!.photos.find(p=>p.ownerId==='host')!.id);await flush();
 expect(display.snapshot().game?.phase).toBe('result');expect(display.snapshot().game?.votes).toEqual({});expect(display.snapshot().images).toEqual({});
});
it('abgelehntes Display bekommt weder Snapshot noch Fotokanalzugriff',async()=>{
 const {host,net}=await pair('PARTY'),display=create(net);const joining=display.join('TV',host.snapshot().roomCode,'DISPLAY');await flush();host.approve(host.snapshot().requests[0].id,false);await joining;expect(display.snapshot().game).toBeNull();expect(display.snapshot().images).toEqual({});expect(host.snapshot().game?.players).toHaveLength(2);
});
it('hält getrennte Spieler länger als fünf Minuten und stellt Punkte sowie Submission wieder her',async()=>{
 const {host,guest,net}=await pair('REMOTE');host.begin(['classic']);await vi.advanceTimersByTimeAsync(7500);await submit(guest,new File(['x'],'guest.jpg',{type:'image/jpeg'}));await submit(host,new File(['x'],'host.jpg',{type:'image/jpeg'}));await host.advanceReveal();await host.advanceReveal();await host.advanceReveal();
 await host.vote(host.snapshot().game!.photos.find(p=>p.ownerId!=='host')!.id);await guest.vote(host.snapshot().game!.photos.find(p=>p.ownerId==='host')!.id);await flush();
 const scores=host.snapshot().game!.players.map(p=>p.score);host.begin(['classic']);await vi.advanceTimersByTimeAsync(7500);await submit(guest,new File(['x'],'guest.jpg',{type:'image/jpeg'}));
 net.disconnect('device-0','device-1');await vi.advanceTimersByTimeAsync(301000);expect(host.snapshot().game?.players).toHaveLength(2);expect(host.snapshot().game?.players[1].connected).toBe(false);
 net.reconnect('device-0','device-1');await flush();expect(host.snapshot().game?.players).toHaveLength(2);expect(host.snapshot().game?.players.map(p=>p.score)).toEqual(scores);expect(guest.snapshot().game?.photos.some(p=>p.ownerId==='device-1')).toBe(true);
});
it('verweigert Displays im Remote-Modus',async()=>{
 const {host,net}=await pair('REMOTE'),display=create(net);await display.join('TV',host.snapshot().roomCode,'DISPLAY');expect(display.snapshot().game).toBeNull();expect(host.snapshot().requests).toEqual([]);
});

it('wiederholt einen fehlgeschlagenen ersten Spielstand-Abruf und beendet die Ladeanzeige',async()=>{
 const net=network(),host=create(net),guest=create(net);await host.create('Host','PARTY');
 const joining=guest.join('Gast',host.snapshot().roomCode);await flush();
 const request=vi.spyOn(net.nodes[1].session.control,'request').mockRejectedValueOnce(new Error('first request lost'));
 host.approve(host.snapshot().requests[0].id,true);await joining;await flush();
 expect(request.mock.calls.filter(([data])=>data==='{"type":"ready"}')).toHaveLength(2);
 expect(guest.snapshot()).toMatchObject({busy:false,online:true,stage:'connected',status:'',game:{phase:'lobby'}});
});
it('führt die Show automatisch vor, pausiert bei Übertragungsfehlern und räumt Timer auf',async()=>{
 vi.spyOn(Math,'random').mockReturnValue(0);
 const {host,guest,net}=await pair('REMOTE');host.begin(['classic']);await vi.advanceTimersByTimeAsync(7500);
 await submit(guest,new File(['x'],'guest.jpg',{type:'image/jpeg'}));await submit(host,new File(['x'],'host.jpg',{type:'image/jpeg'}));
 expect(host.snapshot().game?.revealIndex).toBe(-1);
 net.blockHostPhotos(true);await vi.advanceTimersByTimeAsync(4500);
 expect(host.snapshot().game?.revealIndex).toBe(0);expect(host.snapshot().autoReveal).toBe(false);
 await vi.advanceTimersByTimeAsync(15000);expect(host.snapshot().game?.revealIndex).toBe(0);
 net.blockHostPhotos(false);await host.advanceReveal();
 expect(host.snapshot().game?.revealIndex).toBe(1);expect(Object.keys(guest.snapshot().images)).toHaveLength(2);
 expect(host.snapshot().autoReveal).toBe(true);await vi.advanceTimersByTimeAsync(6500);expect(guest.snapshot().game?.phase).toBe('vote');
 host.leave();guest.leave();expect(vi.getTimerCount()).toBe(0);
});
it('spielt die automatische Show trotz getrennter Spieler weiter',async()=>{
 const {host,guest,net}=await pair('REMOTE');host.begin(['classic']);await vi.advanceTimersByTimeAsync(7500);
 await submit(guest,new File(['x'],'guest.jpg',{type:'image/jpeg'}));await submit(host,new File(['x'],'host.jpg',{type:'image/jpeg'}));
 net.disconnect('device-0','device-1');await vi.advanceTimersByTimeAsync(15000);expect(host.snapshot().game?.revealIndex).toBe(1);
 net.reconnect('device-0','device-1');await flush();expect(guest.snapshot().game?.revealIndex).toBe(1);expect(Object.keys(guest.snapshot().images)).toHaveLength(2);
});
it('synchronisiert drei Runden und ein Finale zu Gästen, blockiert weitere Runden und behält die Lobby für eine Revanche',async()=>{
 const {host,guest}=await pair('REMOTE');host.chooseRounds(3);await flush();expect(guest.snapshot().game?.roundLimit).toBe(3);
 for(let i=0;i<3;i++){
  host.begin(['classic']);await vi.advanceTimersByTimeAsync(7500);
  await submit(guest,new File(['x'],'guest.jpg',{type:'image/jpeg'}));await submit(host,new File(['x'],'host.jpg',{type:'image/jpeg'}));
  await host.advanceReveal();await host.advanceReveal();await host.advanceReveal();
  await host.vote(host.snapshot().game!.photos.find(p=>p.ownerId!=='host')!.id);await guest.vote(host.snapshot().game!.photos.find(p=>p.ownerId==='host')!.id);await flush();
 }
 expect(guest.snapshot().game).toMatchObject({phase:'result',round:3,roundLimit:3});expect(guest.snapshot().images).toEqual({});expect(host.snapshot().images).toEqual({});
 host.begin(['classic']);expect(host.snapshot().countdown).toBe(0);expect(host.snapshot().error).toContain('beendet');
 host.rematch();await flush();expect(guest.snapshot().game).toMatchObject({phase:'lobby',round:0,roundLimit:3});expect(guest.snapshot().game?.players.every(p=>p.score===0)).toBe(true);
 host.chooseRounds(10);await flush();expect(guest.snapshot().game?.roundLimit).toBe(10);
});
it.each(['PARTY','REMOTE'] as const)('spielt Reverse auf getrennten %s-Geräten mit genau einer Fotozuweisung und Cleanup',async mode=>{
 const {host,guest}=await pair(mode);host.configure({style:'REVERSE',winnerBonus:false});host.begin([]);await vi.advanceTimersByTimeAsync(7500);
 await submit(guest,new File(['x'],'guest.jpg',{type:'image/jpeg'}));await submit(host,new File(['x'],'host.jpg',{type:'image/jpeg'}));await flush();
 expect(host.snapshot().game?.phase).toBe('caption');expect(guest.snapshot().game?.phase).toBe('caption');expect(Object.keys(guest.snapshot().images)).toHaveLength(2);
 const g=host.snapshot().game!,assigned=g.assignments['device-1'];expect(g.photos.find(p=>p.id===assigned)?.ownerId).toBe('host');
 await guest.sendText('Der Moment nach dem dritten Kaffee.');await host.sendText('Wenn der Chef die Frontkamera öffnet.');await flush();expect(host.snapshot().game?.phase).toBe('reveal');
 await host.advanceReveal();await host.advanceReveal();await host.advanceReveal();await flush();expect(guest.snapshot().game?.phase).toBe('vote');
 const photos=host.snapshot().game!.photos;await guest.vote(photos.find(p=>p.authorId==='host')!.id);await host.vote(photos.find(p=>p.authorId==='device-1')!.id);await flush();
 expect(host.snapshot().game?.phase).toBe('result');expect(host.snapshot().game?.players.map(p=>p.score)).toEqual([1,1]);expect(guest.snapshot().images).toEqual({});
});
it('sammelt eigene Prompts, präsentiert vor der Auswahl und verwirft Einreichungen beim Mehrheits-Skip',async()=>{
 const {host,guest}=await pair('PARTY');host.configure({style:'CUSTOM'});host.begin([]);await vi.advanceTimersByTimeAsync(3000);expect(guest.snapshot().game?.phase).toBe('write');
 await guest.sendText('Dieses Foto ist ein Kündigungsgrund.');await host.sendText('Wenn der Montag persönlich vorbeikommt.');await flush();expect(guest.snapshot().game?.phase).toBe('prompt');
 await submit(guest,new File(['x'],'too-early.jpg'));expect(host.snapshot().game?.photos).toHaveLength(0);await vi.advanceTimersByTimeAsync(4500);await submit(guest,new File(['x'],'guest.jpg'));expect(host.snapshot().game?.photos).toHaveLength(1);
 const round=host.snapshot().game!.roundId;await guest.skipPrompt();await host.skipPrompt();await flush();expect(host.snapshot().game?.roundId).not.toBe(round);expect(host.snapshot().game?.promptSkips).toBe(1);expect(host.snapshot().images).toEqual({});expect(host.snapshot().game?.photos).toEqual([]);
 host.skipCurrentRound();await flush();expect(guest.snapshot().game?.roundSkipped).toBe(true);expect(guest.snapshot().busy).toBe(false);
});
it('betreibt das Host-Gerät als Bildschirm ohne eigene Einreichung oder Stimme',async()=>{
 const net=network(),host=create(net),a=create(net),b=create(net);await host.create('Bildschirm','PARTY',true);
 for(const guest of [a,b]){const pending=guest.join('Gast',host.snapshot().roomCode);await flush();host.approve(host.snapshot().requests[0].id,true);await pending;}
 host.begin(['classic']);await vi.advanceTimersByTimeAsync(7500);await submit(a,new File(['x'],'a.jpg'));await submit(b,new File(['x'],'b.jpg'));expect(host.snapshot().game?.phase).toBe('reveal');
 await host.advanceReveal();await host.advanceReveal();await host.advanceReveal();const g=host.snapshot().game!;await a.vote(g.photos.find(p=>p.ownerId===b.snapshot().you)!.id);await b.vote(g.photos.find(p=>p.ownerId===a.snapshot().you)!.id);expect(host.snapshot().game?.phase).toBe('result');expect(host.snapshot().game?.players[0].score).toBe(0);
});
it('überspringt eine laufende Verarbeitung und speichert das verspätete Foto nicht',async()=>{
 const net=network();let done!:(blob:Blob)=>void;const host=create(net,()=>new Promise(resolve=>{done=resolve;})),guest=create(net);await host.create('Host','PARTY');const joining=guest.join('Gast',host.snapshot().roomCode);await flush();host.approve(host.snapshot().requests[0].id,true);await joining;
 host.begin(['classic']);await vi.advanceTimersByTimeAsync(7500);const pending=submit(host,new File(['x'],'slow.jpg'));expect(host.snapshot().busy).toBe(true);host.skipCurrentRound();done(jpeg);await pending;await flush();expect(host.snapshot()).toMatchObject({busy:false,images:{},game:{phase:'result',roundSkipped:true}});expect(guest.snapshot().images).toEqual({});
});
it('ersetzt einen ausgestiegenen Spieler zwischen Runden ohne seine bisherigen Punkte zu verlieren',async()=>{
 const {host,guest,net}=await pair('PARTY');host.begin(['classic']);await vi.advanceTimersByTimeAsync(7500);await submit(guest,new File(['x'],'guest.jpg'));await submit(host,new File(['x'],'host.jpg'));await host.advanceReveal();await host.advanceReveal();await host.advanceReveal();await host.vote(host.snapshot().game!.photos.find(p=>p.ownerId!=='host')!.id);await guest.vote(host.snapshot().game!.photos.find(p=>p.ownerId==='host')!.id);const oldScore=host.snapshot().game!.players[1].score;
 host.remove('device-1');const replacement=create(net);const pending=replacement.join('Ersatz',host.snapshot().roomCode);await flush();host.approve(host.snapshot().requests[0].id,true);await pending;await flush();expect(host.snapshot().game!.players[1]).toMatchObject({score:oldScore,removed:true,connected:false});expect(host.snapshot().game!.players.at(-1)?.name).toBe('Ersatz');host.begin(['classic']);await vi.advanceTimersByTimeAsync(7500);expect(replacement.snapshot().game?.phase).toBe('submit');
});
it('spielt eine gemeinsame Bildschirmrunde mit 20 Gästen und blockiert den 21. Spieler',async()=>{
 const net=network(),host=create(net),guests:Array<GameController>=[];await host.create('Bildschirm','PARTY',true);
 for(let i=0;i<20;i++){const guest=create(net);guests.push(guest);const pending=guest.join(`Gast ${i}`,host.snapshot().roomCode);await flush();host.approve(host.snapshot().requests[0].id,true);await pending;}
 const extra=create(net);await extra.join('Zu viel',host.snapshot().roomCode);expect(extra.snapshot().game).toBeNull();expect(host.snapshot().game?.players).toHaveLength(21);host.configure({autoReveal:false});
 host.begin(['classic']);await vi.advanceTimersByTimeAsync(7500);for(const guest of guests)await submit(guest,new File(['x'],'photo.jpg'));expect(host.snapshot().game?.phase).toBe('reveal');for(let i=0;i<21;i++)await host.advanceReveal();expect(host.snapshot().game?.phase).toBe('vote');
 const photos=host.snapshot().game!.photos;for(let i=0;i<20;i++){const other=guests[(i+1)%20].snapshot().you;await guests[i].vote(photos.find(p=>p.ownerId===other)!.id);}await flush();expect(host.snapshot().game?.phase).toBe('result');expect(host.snapshot().game?.players.reduce((n,p)=>n+p.score,0)).toBe(21);expect(guests.every(g=>Object.keys(g.snapshot().images).length===0)).toBe(true);
});
it('teilt Lobby-Reactions mit eigenen Sounds, erlaubt stummes Reagieren und erzwingt das Abschalten',async()=>{
 const {host,guest,net}=await pair('PARTY');
 await guest.react('👏');await flush();expect(host.snapshot().reaction?.emoji).toBe('👏');expect(guest.snapshot().reaction?.emoji).toBe('👏');
 await host.react('🔔');expect(host.snapshot().reaction?.emoji).toBe('👏'); // global burst limit
 await vi.advanceTimersByTimeAsync(1800);
 const sounds=vi.fn();const quietHost=new GameController({session:network().session,sound:sounds});controllers.push(quietHost);await quietHost.create('Solo','PARTY');quietHost.configure({reactionSounds:false});sounds.mockClear();await quietHost.react('🥁');expect(quietHost.snapshot().reaction?.emoji).toBe('🥁');expect(sounds).not.toHaveBeenCalled();
 host.configure({reactionsEnabled:false});await flush();expect(host.snapshot().reaction).toBeNull();expect(guest.snapshot().reaction).toBeNull();expect(guest.snapshot().game?.reactionsEnabled).toBe(false);
 await guest.react('😂');expect(host.snapshot().reaction).toBeNull();await expect(net.nodes[0].session.control.onRequest!(JSON.stringify({type:'reaction',emoji:'😂',roundId:''}),{peerId:'device-1',signal:new AbortController().signal})).rejects.toThrow();
 quietHost.configure({reactionSounds:true});await vi.advanceTimersByTimeAsync(1800);await quietHost.react('🔔');expect(sounds).toHaveBeenLastCalledWith('ding');
 host.configure({reactionsEnabled:true});host.begin(['classic']);await guest.react('😂');expect(host.snapshot().reaction).toBeNull();
});
it('wendet manuelle Präsentation aus der Lobby an und sperrt spätere Änderungen',async()=>{
 const {host,guest}=await pair('PARTY');host.configure({autoReveal:false,hideScores:true,reactionSounds:false});await flush();expect(guest.snapshot().game).toMatchObject({autoReveal:false,hideScores:true,reactionSounds:false});
 host.begin(['classic']);await vi.advanceTimersByTimeAsync(7500);await submit(guest,new File(['x'],'guest.jpg'));await submit(host,new File(['x'],'host.jpg'));
 await vi.advanceTimersByTimeAsync(45000);expect(host.snapshot().game?.revealIndex).toBe(-1);await host.advanceReveal();await vi.advanceTimersByTimeAsync(10000);expect(host.snapshot().game?.revealIndex).toBe(0);
 await host.advanceReveal();await host.advanceReveal();await guest.vote(host.snapshot().game!.photos.find(p=>p.ownerId==='host')!.id);await host.vote(host.snapshot().game!.photos.find(p=>p.ownerId!=='host')!.id);await flush();
 expect(host.snapshot().game?.players.some(p=>p.score>0)).toBe(true);expect(guest.snapshot().game?.players.every(p=>p.score===0)).toBe(true);
 host.configure({style:'REVERSE',hideScores:false});expect(host.snapshot().game).toMatchObject({style:'CLASSIC',hideScores:true,autoReveal:false});expect(host.snapshot().error).toContain('vor der Partie');
});
it('sendet eigene Fotos nicht zurück und beim Reconnect keine bereits gehaltenen Bilder erneut',async()=>{
 const {host,guest,net}=await pair('REMOTE');host.configure({autoReveal:false});host.begin(['classic']);await vi.advanceTimersByTimeAsync(7500);
 const sends=vi.spyOn(net.nodes[0].session.photo,'request');
 await submit(guest,new File(['x'],'guest.jpg'));await submit(host,new File(['x'],'host.jpg'));await host.advanceReveal();await host.advanceReveal();await flush();
 expect(sends).toHaveBeenCalledTimes(1);expect(Object.keys(guest.snapshot().images)).toHaveLength(2);
 net.disconnect('device-0','device-1');net.reconnect('device-0','device-1');await flush();expect(sends).toHaveBeenCalledTimes(1);
 host.skipCurrentRound();await flush();expect(guest.snapshot().images).toEqual({});
});

describe('Schutz privater Rundendaten',()=>{
  it('sendet nach zwei Fehlern bei A erst nach erneuter Bestätigung genau die Vorschau von B',async()=>{
    const {host,guest,net}=await pair('REMOTE',async file=>new Blob([jpeg,file.name],{type:'image/jpeg'}));
    host.begin(['classic']);await vi.advanceTimersByTimeAsync(7500);
    const send=vi.spyOn(net.nodes[1].session.photo,'request');
    send.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'));
    const a=await guest.preparePhoto(new File(['a'],'a.jpg'));
    expect(a).toBeTruthy();expect(send).not.toHaveBeenCalled();
    await guest.confirmPhoto(a!);
    expect(send).toHaveBeenCalledTimes(2);
    expect(host.snapshot().game!.photos).toHaveLength(0);
    expect(guest.snapshot().uncertain).toBe(false);
    guest.cancelPreview();
    expect(guest.previewUrl(a!)).toBeUndefined();
    const b=await guest.preparePhoto(new File(['b'],'b.jpg'));
    expect(b).toBeTruthy();expect(b).not.toBe(a);
    await guest.confirmPhoto(a!);expect(send).toHaveBeenCalledTimes(2);
    await guest.confirmPhoto(b!);await flush();
    expect(host.snapshot().game!.photos[0].id).toBe(b);
    expect(new TextDecoder().decode(send.mock.calls[2][0] as Uint8Array)).toMatch(/b\.jpg$/);
  });
  it('schickt späteren Gästen keine Bildtexte der letzten Runde',async()=>{
    const {host,guest,net}=await pair();host.configure({style:'REVERSE'});host.begin([]);
    await vi.advanceTimersByTimeAsync(7500);
    await submit(guest,new File(['x'],'g.jpg'));await submit(host,new File(['x'],'h.jpg'));await flush();
    await guest.sendText('Vertraulich Gast');await host.sendText('Vertraulich Host');await flush();
    for(let i=0;i<3;i++)await host.advanceReveal();
    host.closeStage();await flush();
    expect(host.snapshot().game?.phase).toBe('result');
    const late=create(net),join=late.join('Spät',host.snapshot().roomCode);await flush();
    host.approve(host.snapshot().requests[0].id,true);await join;await flush();
    expect(late.snapshot().game).toMatchObject({phase:'result',photos:[],prompt:'',votes:{}});
    expect(JSON.stringify(late.snapshot().game)).not.toContain('Vertraulich');
  });
  it('erlaubt das Aussetzen ohne Bild und beendet eine Runde mit nur einem Foto',async()=>{
    const {host,guest}=await pair();host.begin(['classic']);await vi.advanceTimersByTimeAsync(7500);
    await guest.pass();await flush();
    await submit(host,new File(['x'],'h.jpg'));await flush();
    expect(host.snapshot().game).toMatchObject({phase:'result',photos:[]});
    expect(host.snapshot().game?.players.map(p=>p.score)).toEqual([0,0]);
  });
  it('entfernt die lokale Vorschau und den Spielstand nach 90 Sekunden offline',async()=>{
    const {host,guest,net}=await pair();host.begin(['classic']);await vi.advanceTimersByTimeAsync(7500);
    const id=await guest.preparePhoto(new File(['x'],'g.jpg'));
    expect(guest.previewUrl(id!)).toBeTruthy();
    net.disconnect('device-0','device-1');await vi.advanceTimersByTimeAsync(90000);
    expect(guest.previewUrl(id!)).toBeUndefined();expect(guest.snapshot().game).toBeNull();
    net.reconnect('device-0','device-1');await flush();
    expect(guest.snapshot().game?.phase).toBe('submit');
  });
});
