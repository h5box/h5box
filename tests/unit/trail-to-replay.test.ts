// A model's recorded run made into a replay's steps (scripts/trail-to-replay.mjs): the same calls with the same arguments (the
// run's folder as {{dir}}), its failed calls kept and marked, and only the curation it allows (a call left out with a reason, the
// words smoothed without new numbers, titles, holds); the recorder's tools with the title a call must give (scripts/record-agent.mjs).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { redact, withTitles } from '../../scripts/record-agent.mjs';
import { convert, edits, module } from '../../scripts/trail-to-replay.mjs';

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
    assert.deepEqual(changes, ['参数里的 /root/Desktop 换成 {{dir}}（1 个调用：1.1）：模型在这个目录里做；回放在页面给的目录里做']);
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
    assert.equal(changes.length, 4);
    assert.match(changes[1], /^2\.2 去掉 bash「等一下」：等待/);
  });

  it('refuses what curation may not do', () => {
    assert.throws(() => convert(trail, { say: { '3': '中国排第 2，涨了 9 倍。' } }), /9 is not in the model's words/);
    assert.throws(() => convert(trail, { drop: { '2.2': '' } }), /say why/);
    assert.throws(() => convert(trail, { title: { '4.1': 'x' } }), /no such call/);
    assert.throws(() => convert(trail, { say: { '9': 'x' } }), /no such turn/);
    // A call that failed for the model stays; words where it said none would be a step added.
    assert.throws(() => convert(trail, { drop: { '2.1': '跑错了' } }), /2\.1: it failed for the model/);
    assert.throws(() => convert(trail, { say: { '2': '我算一下。' } }), /say 2: the model said nothing/);
    assert.throws(() => convert(trail, { say: { '2': '' } }), /say 2: the model said nothing/);
    // Only the curations there are, each by its kind of key; a hold of some time; a title without new numbers.
    assert.throws(() => convert(trail, { args: { '1.1': {} } } as never), /args: not a curation/);
    assert.throws(() => convert(trail, { drop: { '2': 'x' } }), /drop 2: a call/);
    assert.throws(() => convert(trail, { say: { '3.1': 'x' } }), /say 3\.1: a turn/);
    assert.throws(() => convert(trail, { hold: { '1.1': 0 } }), /hold 1\.1: 0 is not a time/);
    assert.throws(() => convert(trail, { hold: { '1.1': '900' } } as never), /hold 1\.1: 900 is not a time/);
    assert.throws(() => convert(trail, { title: { '2.3': '再算 1995 年' } }), /title 2\.3: 1995 is not in the model's title/);
  });

  it('makes the replay module as it is in the repository, of its trails and curation', async () => {
    const dir = new URL('../../demo/replay/trails/', import.meta.url);
    const read = (f: string) => JSON.parse(fs.readFileSync(new URL(f, dir), 'utf8'));
    const edit = read('gdp.edit.json');
    const made = module('gdp', { zh: convert(read('gdp.zh.json'), edit.zh), en: convert(read('gdp.en.json'), edit.en) });
    assert.equal(made, fs.readFileSync(new URL('gdp.ts', dir), 'utf8'), 'demo/replay/trails/gdp.ts: node scripts/trail-to-replay.mjs --id gdp');
  });

  it('binds a value the model read in an output to the same output when played back', () => {
    const run = {
      dir: '/root/Desktop',
      end: 'answer',
      turns: [
        { text: '', calls: [call('bash', '找控制通道', { command: 'ctl --list' }, '{"pid":56,"socket":"/run/user/0/deckcraft/control-56.sock"}')] },
        { text: '', calls: [call('write_file', '写脚本', { path: '/tmp/a.py', content: "SOCK = '/run/user/0/deckcraft/control-56.sock'" }, 'Created /tmp/a.py')] },
      ],
    };
    const bind = { pid: { from: '1.1', pattern: 'deckcraft/control-(\\d+)\\.sock' } };
    const { steps, changes } = convert(run, { bind });
    assert.deepEqual((steps[0] as { capture: unknown }).capture, { name: 'pid', pattern: bind.pid.pattern });
    assert.deepEqual((steps[1] as { args: unknown }).args, { path: '/tmp/a.py', content: "SOCK = '/run/user/0/deckcraft/control-{{pid}}.sock'" });
    assert.match(changes[0], /^1\.1 起参数里的 deckcraft\/control-56\.sock 换成 deckcraft\/control-\{\{pid\}\}\.sock/);
    // Used before the output that gave it: not something the model read there.
    assert.throws(() => convert({ ...run, turns: [run.turns[1], run.turns[0]] }, { bind: { pid: { from: '2.1', pattern: bind.pid.pattern } } }), /1\.1 uses deckcraft\/control-56\.sock before 2\.1/);
    assert.throws(() => convert(run, { bind, drop: { '1.1': 'x' } }), /1\.1 is dropped/);
  });

  it('lists a rewording by the parts of lines it changed', () => {
    assert.deepEqual(edits('完成了。\n年均 7.6%，翻了约 8.9 倍。\n成品文件（在 /root/Desktop）：\n- a.png', '完成了。\n年均 7.6%，是 1995 年的约 8.9 倍。\n成品文件：\n- a.png\n- b.png'), [
      '“年均 7.6%，翻了约 8.9 倍。” → “年均 7.6%，是 1995 年的约 8.9 倍。”',
      '“成品文件（在 /root/Desktop）：” → “成品文件：”',
      '加一行“- b.png”',
    ]);
    assert.deepEqual(edits('a\nb', 'a'), ['去掉一行“b”']);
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
    // As a JSON string has it (a trail is written as JSON).
    const key = 'sk-a"b\\c';
    assert.equal(redact(JSON.stringify({ said: `bad key ${key}` }), key), '{"said":"bad key [key]"}');
  });
});
