const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../background/service_worker.js'), 'utf8');
const event = () => ({ addListener() {} });
function setup(tasks) {
  const c = { console, URL, Uint8Array, setTimeout, clearTimeout, crypto: { randomUUID: () => 'mock' },
    chrome: { storage: { local: { get: async () => ({}), set: async () => {} } },
      runtime: { onInstalled: event(), onStartup: event(), onMessage: event(), sendMessage: async () => {} },
      alarms: { get: (_n, cb) => cb({}), onAlarm: event(), create: async () => {} } } };
  vm.createContext(c); vm.runInContext(source, c);
  c.waitForTabLoaded = async () => {};
  c.executeInTabDirect = async () => ({ ok: true, tasks });
  c.scanDingTalkDocTab = async () => ({ ok: true, tasks });
  return c;
}
const original = { row: 3, targetCell: 'C3', content: '旧正文', account: '虚构账号', targetSheetId: 'mock-sheet' };
const item = () => ({ task: { ...original }, taskDocUrl: 'https://docs.qq.com/sheet/mock', taskSheetId: 'mock-sheet', resolvedAccount: '虚构账号' });

test('当前文档匹配时恢复旧任务的安全快照', async () => {
  const snapshot = { sheetId: 'mock-sheet', row: 3, content: '旧正文', account: '虚构账号', accountCol: 0 };
  const c = setup([{ ...original, writeSnapshot: snapshot }]); const b = item();
  await c.verifyCurrentDocumentTasks({ id: 1 }, [b], x => x);
  assert.equal(b.task.writeSnapshot.content, '旧正文');
});

test('正文、账号或目标行改变，以及读取失败时禁止提交', async () => {
  for (const rows of [[{ ...original, content: '新正文' }], [{ ...original, account: '虚构账号乙' }], [], [{ ...original, targetCell: 'C4' }], [{ ...original, imgUrls: ['https://mock.invalid/new.png'] }], [{ ...original, writeSnapshot: { account: '', accountCol: -1 } }]]) {
    const c = setup(rows);
    await assert.rejects(c.verifyCurrentDocumentTasks({ id: 1 }, [item()], x => x));
  }
  const c = setup([]); c.executeInTabDirect = async () => { throw new Error('mock failure'); };
  await assert.rejects(c.verifyCurrentDocumentTasks({ id: 1 }, [item()], x => x));
  await assert.rejects(c.verifyCurrentDocumentTasks(null, [item()], x => x));
});

test('群发逐行检查，纯文本任务不依赖文档', async () => {
  const c = setup([{ ...original, writeSnapshot: { row: 3 } }]);
  const second = item(); second.task = { ...second.task, row: 4, targetCell: 'C4' };
  await assert.rejects(c.verifyCurrentDocumentTasks({ id: 1 }, [item(), second], x => x));
  await c.verifyCurrentDocumentTasks(null, [{ task: { targetCell: '-' } }], x => x);
});

test('扫表识别的投票任务按writeSnapshot.content核验文档一致性', async () => {
  const rawCell = '你经常去咖啡馆吗？\nA. 经常去\nB. 偶尔去';
  const snapshot = { sheetId: 'mock-sheet', row: 3, content: rawCell, account: '虚构账号', accountCol: 0 };
  const c = setup([{ ...original, content: rawCell, writeSnapshot: snapshot }]);
  const pollItem = item();
  pollItem.task = {
    ...original,
    content: '你经常去咖啡馆吗？',
    poll: { title: '你经常去咖啡馆吗？', options: ['经常去', '偶尔去'], days: 30 },
    writeSnapshot: snapshot,
  };
  await c.verifyCurrentDocumentTasks({ id: 1 }, [pollItem], (x) => x);

  const cChanged = setup([{ ...original, content: '文档已被他人修改', writeSnapshot: snapshot }]);
  await assert.rejects(cChanged.verifyCurrentDocumentTasks({ id: 1 }, [pollItem], (x) => x));
});

test('文档标签页执行脚本超时时自动切换后台临时页恢复校验，不拖死整批任务', async () => {
  const snapshot = { sheetId: 'mock-sheet', row: 3, content: '旧正文', account: '虚构账号', accountCol: 0 };
  const c = setup([{ ...original, writeSnapshot: snapshot }]);
  const createdTabs = [];
  const calledTabIds = [];
  const passedTimeouts = [];
  c.chrome.tabs = {
    get: async (id) => ({ id, status: 'complete', discarded: false, active: false, url: 'https://docs.qq.com/sheet/mock' }),
    create: async ({ url }) => {
      const id = 900 + createdTabs.length + 1;
      createdTabs.push({ id, url });
      return { id, status: 'complete', discarded: false, active: false, url };
    },
    remove: async () => {},
  };
  c.executeInTabDirect = async (tabId, _fn, _args, _world, _url, _allowRetry, _isCancelled, timeoutMs) => {
    calledTabIds.push(tabId);
    passedTimeouts.push(timeoutMs);
    if (tabId === 1) {
      throw new Error('executeScript 注入异常: 页面脚本执行超时 (25秒)');
    }
    return { ok: true, tasks: [{ ...original, writeSnapshot: snapshot }] };
  };
  const b = item();
  await c.verifyCurrentDocumentTasks({ id: 1 }, [b], (x) => x);
  assert.equal(createdTabs.length, 1, '原标签页超时后应创建后台临时页兜底');
  assert.deepEqual(calledTabIds, [1, 901]);
  assert.ok(passedTimeouts.every((t) => typeof t === 'number' && t <= 30000), `应使用短超时而非120秒: ${passedTimeouts}`);
  assert.equal(b.task.writeSnapshot.content, '旧正文');
});
