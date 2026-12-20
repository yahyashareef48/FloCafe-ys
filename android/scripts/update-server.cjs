'use strict';

// Stands in for GitHub Releases in the emulator self-update test: serves a folder with Range
// support, at a limited rate so the download can be watched, and drops the first APK transfer
// once after --drop-after bytes so the app has to resume it. Logs one JSON line per request.
// Usage: node update-server.cjs <dir> <port> [--rate BYTES_PER_SECOND] [--drop-after BYTES]
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { parseArgs } = require('node:util');

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { rate: { type: 'string' }, 'drop-after': { type: 'string' } },
});
const [dir, port] = positionals;
const rate = Number(values.rate || 0);
let dropAfter = Number(values['drop-after'] || 0);

/** Resolves when the response can take more data, or is gone. */
function writable(res) {
  return new Promise((resolve) => {
    const done = () => {
      res.off('drain', done);
      res.off('close', done);
      resolve();
    };
    res.on('drain', done);
    res.on('close', done);
  });
}

const log = (entry) => console.log(JSON.stringify({ at: new Date().toISOString(), ...entry }));

http
  .createServer((req, res) => {
    const file = path.join(dir, path.basename(decodeURIComponent(new URL(req.url, 'http://x').pathname)));
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
      log({ path: req.url, status: 404 });
      res.writeHead(404).end();
      return;
    }
    const size = fs.statSync(file).size;
    const range = /^bytes=(\d+)-$/.exec(req.headers.range || '');
    const start = range ? Number(range[1]) : 0;
    if (start >= size) {
      log({ path: req.url, range: req.headers.range, status: 416 });
      res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end();
      return;
    }
    const status = range ? 206 : 200;
    const headers = { 'Content-Length': size - start, 'Accept-Ranges': 'bytes', 'Content-Type': 'application/octet-stream' };
    if (range) headers['Content-Range'] = `bytes ${start}-${size - 1}/${size}`;
    res.writeHead(status, headers);
    const drop = file.endsWith('.apk') && dropAfter > 0 ? dropAfter : 0;
    if (drop) dropAfter = 0;
    log({ path: req.url, range: req.headers.range || null, status, from: start, size, drop: drop || null });
    const stream = fs.createReadStream(file, { start, highWaterMark: 64 * 1024 });
    res.on('close', () => stream.destroy());
    (async () => {
      let sent = 0;
      const started = Date.now();
      for await (const chunk of stream) {
        sent += chunk.length;
        if (drop && sent >= drop) {
          res.socket.destroy();
          log({ path: req.url, dropped: true, sent });
          return;
        }
        if (!res.write(chunk)) await writable(res);
        const ahead = rate > 0 ? (sent / rate) * 1000 - (Date.now() - started) : 0;
        if (ahead > 0) await new Promise((resolve) => setTimeout(resolve, ahead));
      }
      res.end();
      log({ path: req.url, done: true, sent });
    })().catch((error) => log({ path: req.url, error: error.message }));
  })
  .listen(Number(port), '127.0.0.1', () => log({ listening: Number(port), dir }));
