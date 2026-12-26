const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer } = require('node:http');
const express = require('express');
const axios = require('axios');

test('fetch extracts text, counts and media from a local HTML fixture', async (t) => {
  // Import the real app without opening its normal public listener.
  const listen = t.mock.method(express.application, 'listen', () => {});
  const app = require('../server');
  listen.mock.restore();
  t.mock.method(axios, 'get', async () => ({
    data: `<article>
      <span class="fullname">Sam</span><span class="username">@sam</span>
      <span class="tweet-date"><a title="Dec 25, 2026"></a></span>
      <div class="tweet-content"> One &amp; <strong>two</strong><br> today </div>
      <div class="tweet-content">Ignore a later tweet</div>
      <span><i class="icon-heart"></i><i class="icon-heart"></i>42</span>
      <a class="attachment image"><img src="/pic/example.png"><img></a>
      <a class="attachment image"><img src="/pic/more.jpg?a=1&amp;b=2"></a>
    </article>`
  }));

  const server = createServer(app).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const url = new URL('/fetch', `http://127.0.0.1:${server.address().port}`);
  url.searchParams.set('url', 'https://x.com/sam/status/123');
  const response = await fetch(url);
  assert.equal(response.status, 200);
  const { content } = await response.json();
  assert.equal(content.text, 'One & two today');
  assert.equal(content.author, 'Sam');
  assert.equal(content.username, '@sam');
  assert.equal(content.timestamp, 'Dec 25, 2026');
  assert.deepEqual(content.stats, { replies: '0', retweets: '0', likes: '42' });
  assert.deepEqual(content.media, [
    `https://${content.nitterInstance}/pic/example.png`,
    `https://${content.nitterInstance}/pic/more.jpg?a=1&b=2`
  ]);
});
