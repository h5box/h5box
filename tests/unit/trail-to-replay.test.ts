// A model's recorded run made into a replay's steps (scripts/trail-to-replay.mjs): the same calls with the same arguments (the
// run's folder as {{dir}}), its failed calls kept and marked, and only the curation it allows (a call left out with a reason, the
// words smoothed without new numbers, titles, holds); the recorder's tools with the title a call must give (scripts/record-agent.mjs).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { redact, withTitles } from '../../scripts/record-agent.mjs';
import { convert, module } from '../../scripts/trail-to-replay.mjs';

const call = (tool: string, title: string, args: unknown, output: string, ms = 1000, isError = false) => ({ id: 'c', tool, title, args, output, isError, ms });
const trail = {
  dir: '/root/Desktop',
  end: 'answer',
  turns: [
    { text: '先看看数据。', calls: [call('bash', '看数据', { command: 'wc -l /root/Desktop/a.csv' }, '271 /root/Desktop/a.csv', 300)] },
    {
      text: '',
      calls: [
        call('bash', '算排名', { command: 'python3 rank.py' }, 'Traceback\nKeyError: 1995\nExit code 1.', 2000),
        call('bash', '等一下', { command: 'sleep 1' }, '', 1000),
        call('bash', '再算', { command: 'python3 rank.py 2' }, 'Guyana 11.83\nChina 8.93', 2400),
      ],
    },
    { text: '中国排第 2，30 年涨了 8.93 倍。', calls: [] },
  ],
};

describe('trail-to-replay', () => {
  it('makes the steps of the run: its words, its calls with the folder as {{dir}}, failed calls marked', () => {
    const { steps, changes, calls } = convert(trail);
    assert.deepEqual(steps, [
      { say: '先看看数据。' },
      { tool: 'bash', title: '看数据', args: { command: 'wc -l {{dir}}/a.csv' }, hold: 800 },
      { tool: 'bash', title: '算排名', args: { command: 'python3 rank.py' }, fails: true, hold: 2600 },
      { tool: 'bash', title: '等一下', args: { command: 'sleep 1' }, hold: 1300 },
      { tool: 'bash', title: '再算', args: { command: 'python3 rank.py 2' }, show: true, hold: 3100 },
      { say: '中国排第 2，30 年涨了 8.93 倍。' },
    ]);
    assert.deepEqual(changes, []);
    assert.deepEqual(calls.map((c) => [c.key, c.fails]), [['1.1', false], ['2.1', true], ['2.2', false], ['2.3', false]]);
  });

  it('curates as asked, and lists each', () => {
    const { steps, changes } = convert(trail, {
      drop: { '2.2': '等待，没带来新信息' },
      say: { '3': '中国排第 2：30 年涨到 8.93 倍。' },
      title: { '2.3': '改正后重算' },
      hold: { '1.1': 1500 },
      show: { '1.1': true },
    });
    assert.equal(steps.length, 5);
    assert.deepEqual(steps[1], { tool: 'bash', title: '看数据', args: { command: 'wc -l {{dir}}/a.csv' }, show: true, hold: 1500 });
    assert.equal((steps[3] as { title: string }).title, '改正后重算');
    assert.deepEqual(steps[4], { say: '中国排第 2：30 年涨到 8.93 倍。' });
    assert.equal(changes.length, 3);
    assert.match(changes[0], /^2\.2 去掉 bash「等一下」：等待/);
  });

  it('refuses what curation may not do', () => {
    assert.throws(() => convert(trail, { say: { '3': '中国排第 2，涨了 9 倍。' } }), /9 is not in the model's words/);
    assert.throws(() => convert(trail, { drop: { '2.2': '' } }), /say why/);
    assert.throws(() => convert(trail, { title: { '4.1': 'x' } }), /no such call/);
    assert.throws(() => convert(trail, { say: { '9': 'x' } }), /no such turn/);
  });

  it('writes a module of both languages', () => {
    const text = module('gdp', { zh: convert(trail), en: convert(trail) });
    assert.match(text, /^\/\/ Made by scripts\/trail-to-replay\.mjs/);
    assert.match(text, /export const steps: Record<'zh' \| 'en', Step\[\]> = \{\n {2}zh: \[\n {4}\{"say":"先看看数据。"\},/);
  });
});

describe('record-agent', () => {
  it('asks every call for a title', () => {
    const [t] = withTitles([{ type: 'function', function: { name: 'bash', description: 'd', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } } }]);
    assert.deepEqual(Object.keys(t.function.parameters.properties), ['title', 'command']);
    assert.deepEqual(t.function.parameters.required, ['title', 'command']);
  });

  it('takes the key out of what it writes', () => {
    assert.equal(redact('Incorrect API key: sk-abc123; again sk-abc123', 'sk-abc123'), 'Incorrect API key: [key]; again [key]');
  });
});
