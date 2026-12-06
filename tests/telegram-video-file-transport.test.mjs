import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { Writable } from 'node:stream';
import ts from 'typescript';

const fixture=mkdtempSync(path.join(tmpdir(),'telegram-video-file-transport-'));
writeFileSync(path.join(fixture,'package.json'),'{"type":"commonjs"}');
writeFileSync(path.join(fixture,'telegram-bot.js'),ts.transpileModule(readFileSync(new URL('../app/lib/telegram-bot.ts',import.meta.url),'utf8'),
  {compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,esModuleInterop:true}}).outputText);
const require=createRequire(import.meta.url),https=require('node:https');
const {telegramVideoFileRequest,telegramScheduledMediaFileRequest,telegramRelayAlbumRequest}=require(path.join(fixture,'telegram-bot.js'));
const video=Buffer.concat([Buffer.from([0,0,0,24]),Buffer.from('ftypisom0000000000000'),Buffer.alloc(150000,7)]);
const filename=path.join(fixture,'private.mp4');writeFileSync(filename,video);
const upload={path:filename,fileName:'private.mp4',bytes:video.length};
const parameters={chat_id:-100123,reply_markup:{inline_keyboard:[[{text:'Website',url:'https://365freebonus.com/'}]]},supports_streaming:true};
test.after(()=>rmSync(fixture,{recursive:true,force:true}));
function transport(t,reply,{early=false,error=false}={}) {
  const requests=[];
  t.mock.method(https,'request',(options,callback)=>{
    const chunks=[],entry={options,chunks};requests.push(entry);let answered=false;
    const answer=()=>{if(answered)return;answered=true;const response=new EventEmitter();response.setEncoding=()=>{};
      response.destroy=()=>response.emit('error',new Error('closed'));
      callback(response);queueMicrotask(()=>{response.emit('data',typeof reply==='string'?reply:JSON.stringify(reply));response.emit('end');response.emit('close');});};
    const outgoing=new Writable({autoDestroy:false,write(chunk,_encoding,done){chunks.push(Buffer.from(chunk));
      if(error){done(new Error('network unavailable'));return;}if(early)answer();done();},final(done){answer();done();}});
    entry.outgoing=outgoing;return outgoing;
  });return requests;
}

test('private video transport streams one MP4 with exact multipart length and no caption or public URL',async t=>{
  const requests=transport(t,{ok:true,result:{message_id:7,chat:{id:-100123},video:{file_id:'fixture'}}});
  const result=await telegramVideoFileRequest('fixture-token',parameters,upload);
  assert.equal(result.ok,true);assert.equal(requests.length,1);
  const {options,chunks}=requests[0],body=Buffer.concat(chunks),text=body.toString('latin1');
  assert.equal(options.path,'/botfixture-token/sendVideo');assert.equal(options.hostname,'api.telegram.org');
  assert.equal(body.length,options.headers['Content-Length']);assert.equal(body.includes(video),true);
  assert.ok(chunks.length>2,'file is written in bounded chunks');
  assert.ok(text.includes('name="video"; filename="private.mp4"'));assert.ok(text.includes('Content-Type: video/mp4'));
  assert.equal(text.includes('name="caption"'),false);assert.equal(text.includes(filename),false);
});
test('private video transport preserves explicit rejection and retry metadata even when Telegram responds early',async t=>{
  const requests=transport(t,{ok:false,error_code:429,parameters:{retry_after:37}},{early:true});
  assert.deepEqual(await telegramVideoFileRequest('fixture-token',parameters,upload),{ok:false,code:429,retryAfter:37});
  assert.equal(requests.length,1);assert.ok(Buffer.concat(requests[0].chunks).length<video.length);
});
test('private video transport does not automatically retry an ambiguous network result',async t=>{
  const requests=transport(t,null,{error:true});
  assert.equal(await telegramVideoFileRequest('fixture-token',parameters,upload),null);assert.equal(requests.length,1);
});
test('private video transport rejects replaced size, symlinks and caption fields before networking',async t=>{
  const requests=transport(t,{ok:true,result:{message_id:7}}),link=path.join(fixture,'symlink.mp4');symlinkSync(filename,link);
  for(const [params,file] of [[parameters,{...upload,bytes:video.length+1}],
    [parameters,{...upload,path:link}],[{...parameters,caption:'must never send text'},upload],
    [parameters,{...upload,bytes:50*1024*1024+1}]]) assert.equal(await telegramVideoFileRequest('fixture-token',params,file),null);
  assert.equal(requests.length,0);
});
test('private video transport treats malformed Telegram results as unknown',async t=>{
  const requests=transport(t,'{broken json');assert.equal(await telegramVideoFileRequest('fixture-token',parameters,upload),null);assert.equal(requests.length,1);
});

test('scheduled media streams the caption and original file in one kind-specific Telegram request', async t => {
  const requests = transport(t, { ok: true, result: { message_id: 7, chat: { id: -100123 } } });
  const caption = 'Morning offer\n\n📣 Today only. ';
  for (const [kind, mime, method] of [['photo', 'image/png', 'sendPhoto'], ['animation', 'image/gif', 'sendAnimation'],
    ['video', 'video/mp4', 'sendVideo']]) {
    const result = await telegramScheduledMediaFileRequest('fixture-token', -100123, caption, { ...upload, kind, mime });
    assert.equal(result.ok, true);
    const { options, chunks } = requests.at(-1), body = Buffer.concat(chunks);
    assert.equal(options.path, `/botfixture-token/${method}`);
    assert.equal(body.length, options.headers['Content-Length']);
    assert.ok(body.includes(Buffer.from(`name="caption"\r\n\r\n${caption}\r\n`)));
    assert.ok(body.includes(Buffer.from(`name="${kind}"; filename="private.mp4"\r\nContent-Type: ${mime}`)));
    assert.ok(body.includes(video));
    assert.ok(chunks.length > 2, 'file is streamed in bounded chunks');
  }
  assert.equal(requests.length, 3);
});

function albumFile(kind, caption = "") {
  return { kind, mime: kind === "photo" ? "image/jpeg" : "video/mp4", bytes: Buffer.from("original-" + kind),
    caption, entities: caption ? [{ type: "bold", offset: 0, length: caption.length }] : [], spoiler: false };
}

test('sends mixed photo/video as one album with the original order, shared caption formatting and no duplicate text message', async t => {
  const results = [{ message_id: 7 }, { message_id: 8 }];
  const requests = transport(t, { ok: true, result: results });
  const first = albumFile("video", "Hello"), photo = albumFile("photo");
  let reads = 0;
  const { bytes, ...second } = photo;
  const media = [first, { ...second, byteLength: bytes.length, readBytes: () => { reads++; return bytes; }, spoiler: true }];
  assert.deepEqual(await telegramRelayAlbumRequest("fixture", -100123, media), { ok: true, result: results });
  assert.equal(requests.length, 1);
  assert.equal(reads, 1);
  const { options, chunks } = requests[0];
  const payload = Buffer.concat(chunks);
  assert.equal(options.path, "/botfixture/sendMediaGroup");
  assert.equal(options.headers["Content-Length"], payload.length);
  const text = payload.toString();
  const descriptors = JSON.parse(text.match(/name="media"\r\n\r\n([^\r]+)\r\n/)[1]);
  assert.deepEqual(descriptors, [
    { type: "video", media: "attach://media0", caption: "Hello", caption_entities: first.entities, supports_streaming: true },
    { type: "photo", media: "attach://media1", caption: "", caption_entities: [], has_spoiler: true },
  ]);
  assert.ok(text.includes('name="media0"; filename="media0.mp4"') && text.includes('name="media1"; filename="media1.jpg"'));
  assert.ok(payload.includes(first.bytes) && payload.includes(bytes));
});

test('rejects invalid sizes and unsupported file spoilers before upload, and groups original files for non-MP4 video', async t => {
  const requests = transport(t, { ok: true, result: [{message_id: 1}, {message_id: 2}] });
  const photo = albumFile("photo"), video = albumFile("video"), mov = { ...video, mime: "video/quicktime" };
  for (const files of [[photo], Array(11).fill(photo), [{ ...photo, spoiler: true }, mov]]) {
    assert.equal(await telegramRelayAlbumRequest("fixture", -100123, files), null);
  }
  assert.equal(requests.length, 0);
  assert.ok((await telegramRelayAlbumRequest("fixture", -100123, [mov, video])).ok);
  const text = Buffer.concat(requests[0].chunks).toString();
  assert.equal(text.match(/"type":"document"/g)?.length, 2);
  assert.ok(text.includes('filename="media0.mov"'));
  assert.ok((await telegramRelayAlbumRequest("fixture", -100123, [photo, mov])).ok);
  assert.equal(Buffer.concat(requests[1].chunks).toString().match(/"type":"document"/g)?.length, 2);
});

test('a partial or ambiguous album response never triggers a second upload', async t => {
  const requests = transport(t, { ok: true, result: [{message_id: 1}] });
  assert.equal(await telegramRelayAlbumRequest("fixture", -100123, [albumFile("photo"), albumFile("video")]), null);
  assert.equal(requests.length, 1);
});
