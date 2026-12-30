// dsh-model-router — 前端模块（lib/client.js）可测部分：
//   1. 模块能脱离宿主加载（__ModuleLoader__ 描述符 + factory 不抛），
//      且生产导出面只有 apply（测试钩子只在 __DSH_MR_TEST__ 打开时出现）；
//   2. 统一模型 ID 自动完成的纯逻辑：候选归并（routeIdBaseCandidates）、
//      过滤排序（rankRouteIdCandidates）、组合框键盘语义（idKeyAction）。
//
// lib/client.js 是宿主前端模块，不是 Node 入口：没有 ESM import/export，
// 只在顶层调 window.__ModuleLoader__.load({id, factory})。这里用 vm 沙箱
// 接住描述符，再用假 require（react / primitives 桩）跑 factory —— factory
// 体内只定义组件与 apply，不触发任何 hook 或 DOM 调用。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

// ---- 最小 React 钩子桩：按调用顺序复用状态单元格，set 只改单元格 ----
function makeRunner() {
  const cells = []
  let idx = 0
  const flat = (arr) => {
    const out = []
    for (const v of arr) {
      if (Array.isArray(v)) out.push(...flat(v))
      else if (v !== null && v !== undefined && v !== false) out.push(v)
    }
    return out
  }
  const R = {
    Fragment: 'Fragment',
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: flat(children) }),
    useState: (init) => {
      const i = idx++
      if (!(i in cells)) cells[i] = typeof init === 'function' ? init() : init
      const set = (v) => { cells[i] = typeof v === 'function' ? v(cells[i]) : v }
      return [cells[i], set]
    },
    useRef: (init) => {
      const i = idx++
      if (!(i in cells)) cells[i] = { current: init }
      return cells[i]
    },
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    useSyncExternalStore: (_sub, get) => get(),
    useId: () => ':r0:',
    // 挂载即执行副作用（面板挂载后立即请求 /state）；清理函数忽略
    useEffect: (fn) => { try { fn() } catch { /* 清理阶段抛错不遮蔽渲染断言 */ } },
  }
  const render = (fn) => { idx = 0; return fn(R) }
  return { R, cells, render }
}

// ---- 元素树查询 ----
const find = (node, pred, out = []) => {
  if (!node || typeof node !== 'object') return out
  if (pred(node)) out.push(node)
  for (const c of node.children || []) find(c, pred, out)
  return out
}
const idInput = (tree) => find(tree, (n) => n.type === 'input' && n.props.name === 'newRouteId')[0]
const idList = (tree) => find(tree, (n) => n.props && n.props.id === 'dsh-mr-idlist')[0]
const optItems = (tree) => find(tree, (n) => n.type === 'li' && n.props.role === 'option')
const idOf = (item) => item.children.find((c) => c.props.className === 'dsh-mr-iditem-name').children[0]
const routeIds = (tree) => find(tree, (n) => n.type === 'code' && n.props.className === 'dsh-mr-id').map((n) => n.children[0])
const addBtn = (tree) => find(tree, (n) => n.type === 'button' && n.props.className === 'dsh-mr-add' && 'disabled' in n.props)[0]
const press = (input, k) => {
  let prevented = false
  input.props.onKeyDown({ key: k, preventDefault: () => { prevented = true } })
  return prevented
}
const type = (input, value) => input.props.onChange({ target: { value } })

// vm 沙箱里的数组/对象与测试进程不共享原型，deepStrictEqual 会因 realm 不一致
// 报「same structure but are not reference-equal」。统一过一遍 JSON 搬回本域。
const L = (v) => JSON.parse(JSON.stringify(v))
const ids = (list) => L(list).map((c) => c.id)

// react 桩：factory 体内不会渲染组件，只需要 createElement/Fragment 存在
const reactStub = { createElement: () => ({}), Fragment: {} }
// primitives 桩：0.2.0 重编了图标命名，factory 顶层只取名字
const primitivesStub = {
  IconChevronUpOutline14: 'chevron-up',
  IconChevronDownOutline14: 'chevron-down',
}

function loadClient({ hooks, react, fetch, document } = {}) {
  let desc = null
  const sandbox = {
    console,
    Intl,
    __DSH_MR_TEST__: hooks === true,
    fetch: fetch || (() => Promise.resolve({ json: async () => ({ ok: false }) })),
    document: document || makeDocument(),
    // 定时器统一成空操作：面板的轮询/tick/自动保存去抖在测试里都不该真的跑
    setInterval: () => 0, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {},
  }
  sandbox.window = sandbox
  sandbox.window.__ModuleLoader__ = { load: (d) => { desc = d } }
  vm.createContext(sandbox)
  vm.runInContext(src, sandbox)
  assert.ok(desc, 'window.__ModuleLoader__.load 未被调用')
  const requireStub = (name) => {
    if (name === 'react') return react || reactStub
    if (name === '@deepseek-ai/dsh-client-ui-primitives') return primitivesStub
    throw new Error(`unexpected require: ${name}`)
  }
  return { desc, mod: desc.factory(requireStub) }
}

function makeDocument() {
  return {
    createElement: () => ({ id: '', textContent: '', parentNode: null }),
    head: { appendChild() {} },
    addEventListener() {},
    removeEventListener() {},
  }
}

// 测试主体统一从这里取（flag 打开的那次加载）
const T = loadClient({ hooks: true }).mod.__test__
const { ID_CAND_LIMIT, modelKeyOf, routeIdBaseCandidates, rankRouteIdCandidates, idKeyAction } = T

// ---------------------------------------------------------------------------
// modelKeyOf —— 分组键：模型名 `/` 后的部分（无 `/` 用整串）
// ---------------------------------------------------------------------------
test('modelKeyOf: 取 `/` 后的部分，无 `/` 用整串', () => {
  assert.equal(modelKeyOf('anthropic/claude-sonnet-4.5'), 'claude-sonnet-4.5')
  assert.equal(modelKeyOf('a/b/c'), 'c')
  assert.equal(modelKeyOf('deepseek-v4-flash'), 'deepseek-v4-flash')
  assert.equal(modelKeyOf('deepseek-v4-flash/'), '')
})

test('modelKeyOf: 空值与数字都能得到字符串', () => {
  assert.equal(modelKeyOf(null), '')
  assert.equal(modelKeyOf(undefined), '')
  assert.equal(modelKeyOf(123), '123')
})

// ---------------------------------------------------------------------------
// routeIdBaseCandidates —— 候选 = 目录按模型名归并 + 自定义路由名
// ---------------------------------------------------------------------------
test('routeIdBaseCandidates: 按模型名归并，供应商排序，同一模型名只出一条', () => {
  const catalog = {
    b: ['anthropic/claude-sonnet-4.5', 'deepseek-v4-flash'],
    a: ['claude-sonnet-4.5', 'gemini/gemini-3-pro'],
  }
  const out = L(routeIdBaseCandidates(catalog, {}))
  assert.deepEqual(out.map((c) => c.id), ['claude-sonnet-4.5', 'deepseek-v4-flash', 'gemini-3-pro'])
  const byId = Object.fromEntries(out.map((c) => [c.id, c]))
  assert.deepEqual(byId['claude-sonnet-4.5'].providers, ['a', 'b'])
  assert.equal(byId['claude-sonnet-4.5'].fromCatalog, true)
  assert.deepEqual(byId['deepseek-v4-flash'].providers, ['b'])
  assert.deepEqual(byId['gemini-3-pro'].providers, ['a'])
})

test('routeIdBaseCandidates: 自定义路由名补在后面，且不与目录候选重复', () => {
  const out = L(routeIdBaseCandidates({ a: ['deepseek-v4-flash'] }, { 'deepseek-v4-flash': {}, cheap: {} }))
  assert.deepEqual(out.map((c) => c.id), ['deepseek-v4-flash', 'cheap'])
  assert.deepEqual(out[0].providers, ['a'])
  assert.equal(out[0].fromCatalog, true)
  assert.deepEqual(out[1].providers, [])
  assert.equal(out[1].fromCatalog, false)
})

test('routeIdBaseCandidates: 空值/缺失字段全部安全', () => {
  assert.deepEqual(ids(routeIdBaseCandidates({}, {})), [])
  assert.deepEqual(ids(routeIdBaseCandidates(undefined, undefined)), [])
  assert.deepEqual(ids(routeIdBaseCandidates({ a: null, b: [] }, null)), [])
  assert.deepEqual(
    L(routeIdBaseCandidates({ a: [null, undefined, '', 'ok'] }, {})),
    [{ id: 'ok', providers: ['a'], fromCatalog: true }],
  )
})

test('routeIdBaseCandidates: 不改写入参，providers 是副本', () => {
  const catalog = { a: ['m1', 'm2'], b: ['m1'] }
  const before = JSON.stringify(catalog)
  const out = L(routeIdBaseCandidates(catalog, { m1: {} }))
  assert.equal(JSON.stringify(catalog), before)
  const provs = out.find((c) => c.id === 'm1').providers
  assert.deepEqual(provs, ['a', 'b'])
  provs.push('zzz')
  assert.deepEqual(catalog.b, ['m1'])
})

// ---------------------------------------------------------------------------
// rankRouteIdCandidates —— 过滤（大小写不敏感的子串）+ 排序 + 截断
// ---------------------------------------------------------------------------
const base = [
  { id: 'deepseek-claude', providers: ['volcengine'] },
  { id: 'claude-sonnet-4.5', providers: ['anthropic', 'bailian'] },
  { id: 'deepseek-v4-flash', providers: ['volcengine', 'bailian'] },
  { id: 'cheap', providers: [] },
]

test('rankRouteIdCandidates: 精确 > 前缀 > 包含', () => {
  assert.deepEqual(ids(rankRouteIdCandidates(base, 'claude')), ['claude-sonnet-4.5', 'deepseek-claude'])
})

test('rankRouteIdCandidates: 查询大小写不敏感且去空格', () => {
  assert.deepEqual(ids(rankRouteIdCandidates(base, '  DEEPSEEK-V4  ')), ['deepseek-v4-flash'])
})

test('rankRouteIdCandidates: 空查询按供应商数量降序、再按字母序', () => {
  assert.deepEqual(ids(rankRouteIdCandidates(base, '')), [
    'claude-sonnet-4.5', 'deepseek-v4-flash', 'deepseek-claude', 'cheap',
  ])
  // 非字符串查询等价于空查询
  assert.equal(rankRouteIdCandidates(base, null).length, base.length)
})

test('rankRouteIdCandidates: limit 在排序之后截断', () => {
  assert.deepEqual(ids(rankRouteIdCandidates(base, '', 1)), ['claude-sonnet-4.5'])
  assert.deepEqual(ids(rankRouteIdCandidates(base, 'deepseek', 1)), ['deepseek-v4-flash'])
})

test('rankRouteIdCandidates: 无匹配返回空数组', () => {
  assert.deepEqual(ids(rankRouteIdCandidates(base, 'zzz')), [])
  assert.deepEqual(ids(rankRouteIdCandidates([], 'a')), [])
  assert.deepEqual(ids(rankRouteIdCandidates(null, 'a')), [])
})

test('rankRouteIdCandidates: 返回原候选对象，不排序入参', () => {
  const before = base.map((c) => c.id)
  const hit = rankRouteIdCandidates(base, 'flash')
  assert.equal(hit[0], base.find((c) => c.id === 'deepseek-v4-flash'))
  rankRouteIdCandidates(base, '')
  assert.deepEqual(base.map((c) => c.id), before)
})

test('rankRouteIdCandidates: 跳过空 id 与残缺候选', () => {
  assert.deepEqual(
    ids(rankRouteIdCandidates([null, undefined, { id: '' }, {}, { id: 'ok' }], 'ok')),
    ['ok'],
  )
})

test('ID_CAND_LIMIT: 正整数', () => {
  assert.equal(Number.isInteger(ID_CAND_LIMIT), true)
  assert.ok(ID_CAND_LIMIT > 0)
})

// ---------------------------------------------------------------------------
// idKeyAction —— 组合框键盘语义（open/act/fill/add/prevent）
// ---------------------------------------------------------------------------
test('idKeyAction: ↑↓ 移动高亮并循环', () => {
  assert.equal(idKeyAction('ArrowDown', true, 2, 3).act, 0)
  assert.equal(idKeyAction('ArrowUp', true, 0, 3).act, 2)
  assert.equal(idKeyAction('ArrowUp', true, 1, 3).act, 0)
  // 首次按下从 -1 起步 → 第 0 条
  assert.equal(idKeyAction('ArrowDown', false, -1, 3).act, 0)
  assert.equal(idKeyAction('ArrowUp', true, -1, 3).act, 0)
})

test('idKeyAction: ↑↓ 负责开弹层并 preventDefault', () => {
  const down = idKeyAction('ArrowDown', false, -1, 3)
  assert.equal(down.open, true)
  assert.equal(down.prevent, true)
  assert.equal(down.fill, false)
  assert.equal(down.add, false)
  assert.equal(idKeyAction('ArrowUp', false, -1, 3).prevent, true)
})

test('idKeyAction: 无候选时方向键只开弹层，不给高亮', () => {
  const a = idKeyAction('ArrowDown', false, 2, 0)
  assert.equal(a.open, true)
  assert.equal(a.act, -1)
  assert.equal(a.fill, false)
  assert.equal(a.add, false)
})

test('idKeyAction: 有高亮时回车只填入，不创建路由', () => {
  const a = idKeyAction('Enter', true, 1, 3)
  assert.equal(a.fill, true)
  assert.equal(a.add, false)
  assert.equal(a.open, false)
  assert.equal(a.act, -1)
  assert.equal(a.prevent, true)
})

test('idKeyAction: 无高亮时回车创建路由', () => {
  for (const [open, act] of [[false, -1], [false, 0], [true, -1]]) {
    const a = idKeyAction('Enter', open, act, 3)
    assert.equal(a.fill, false, `open=${open} act=${act}`)
    assert.equal(a.add, true, `open=${open} act=${act}`)
    assert.equal(a.open, false, `open=${open} act=${act}`)
    assert.equal(a.act, -1, `open=${open} act=${act}`)
  }
  // act 越界 == 无高亮，不能当成填入
  assert.equal(idKeyAction('Enter', true, 9, 3).add, true)
  assert.equal(idKeyAction('Enter', true, 9, 3).fill, false)
  // 无候选时回车仍走创建（输入框里可能已经手输了名字）
  assert.equal(idKeyAction('Enter', false, -1, 0).add, true)
})

test('idKeyAction: Escape / Tab 只关闭，无任何副作用', () => {
  for (const key of ['Escape', 'Tab']) {
    const a = idKeyAction(key, true, 1, 3)
    assert.equal(a.open, false, key)
    assert.equal(a.act, -1, key)
    assert.equal(a.fill, false, key)
    assert.equal(a.add, false, key)
    assert.equal(a.prevent, false, key)
  }
})

test('idKeyAction: 普通输入不动弹层，也不阻止按键', () => {
  const a = idKeyAction('f', true, 1, 3)
  assert.equal(a.open, true)
  assert.equal(a.act, 1)
  assert.equal(a.fill, false)
  assert.equal(a.add, false)
  assert.equal(a.prevent, false)
})

test('idKeyAction: act 越界被夹住（输入缩短后不残留越界高亮）', () => {
  const a = idKeyAction('f', true, 9, 2)
  assert.equal(a.act, -1)
  assert.equal(a.open, true)
})

// ---------------------------------------------------------------------------
// 模块加载：脱离宿主也不抛，生产导出面只有 apply
// ---------------------------------------------------------------------------
test('client module: 描述符 id 与 factory 形状', () => {
  const { desc } = loadClient({ hooks: true })
  assert.equal(desc.id, '@welsione/dsh-model-router')
  assert.equal(typeof desc.factory, 'function')
})

test('client module: factory 在桩环境里不抛，生产只导出 apply', () => {
  const { mod } = loadClient({ hooks: false })
  assert.equal(typeof mod.apply, 'function')
  assert.equal(mod.__test__, undefined, '未开测试标记时不应暴露测试钩子')
})

test('client module: 打开测试标记后纯函数可达', () => {
  assert.equal(typeof T.modelKeyOf, 'function')
  assert.equal(typeof T.routeIdBaseCandidates, 'function')
  assert.equal(typeof T.rankRouteIdCandidates, 'function')
  assert.equal(typeof T.idKeyAction, 'function')
  assert.equal(typeof T.ID_CAND_LIMIT, 'number')
})

// ---------------------------------------------------------------------------
// 渲染级冒烟：用最小钩子桩 + 最小 DOM/fetch/cordis ctx 桩真实执行 Panel。
// 断言的是被渲染出来的元素与真实事件流，不是纯函数的复述。
// ---------------------------------------------------------------------------
const DEFAULT_CFG = {
  enabled: true, cooldownMs: 60000, cooldownMaxMs: 3600000, cooldownBackoff: 2,
  retryOnThrottle: true, maxRetriesPerCandidate: 1, retryBackoffMs: 200,
  reasoningEffortsFallback: [], maxSwitchesPerStep: 3, healthRanking: true,
  healthWindowSize: 4, contextAware: true, contextMargin: 0.9,
  contextReserveTokens: 8192, sessionLoadWeight: 1, contentAwareTier: true,
  contentAwareTierTextThreshold: 32768, taskRouting: { enabled: false }, routes: {},
}

async function bootPanel({ catalog = {}, routes = {} } = {}) {
  const runner = makeRunner()
  const cfg = Object.assign({}, DEFAULT_CFG, { routes })
  const saves = []
  const handlers = new Map([
    ['/api/model-router/state', () => ({
      config: cfg, writable: true, catalog, efforts: {}, cooldowns: [], history: [], stats: {}, health: {},
    })],
    ['/api/model-router/model-capabilities', () => ({ capabilities: {}, writable: false })],
    ['/api/model-router/efforts', () => ({ efforts: [] })],
    ['/api/model-router/save', (body) => { saves.push(body); return { config: cfg } }],
  ])
  const fetchStub = (path, opts) => Promise.resolve({
    json: async () => {
      const body = opts && opts.body ? JSON.parse(opts.body) : undefined
      const fn = handlers.get(path)
      if (!fn) throw new Error('unhandled API: ' + path)
      return Object.assign({ ok: true }, await fn(body))
    },
  })
  const { mod } = loadClient({ react: runner.R, fetch: fetchStub })
  const registered = []
  mod.apply({
    inject: (names, fn) => {
      if (!Array.isArray(names) || !names.includes('slots')) return
      fn({
        slots: {
          inject: (_name, cb) => { cb() },
          register: (meta, renderFn) => { registered.push({ meta, renderFn }); return () => {} },
        },
        modelDirectories: undefined,
        sessions: { subagentAddress: () => undefined },
        remote: undefined,
      })
    },
    effect: () => {},
    config: cfg,
  })
  const entry = registered.find((r) => r.meta && r.meta.id === 'model-router')
  assert.ok(entry && entry.renderFn, '未注册 settings.section 入口')
  const Panel = entry.renderFn().type
  runner.render(Panel)                       // 挂载：loading → 骨架
  await new Promise((r) => setImmediate(r))  // 等 /state 解析完写回单元格
  return { cfg, saves, render: () => runner.render(Panel) }
}

// 聚焦输入框并渲染出弹层
function openIdBox(p) {
  idInput(p.render()).props.onFocus()
  return p.render()
}

test('panel: 新路由 ID 输入框按组合框暴露，默认收起', async () => {
  const p = await bootPanel({ catalog: { volcengine: ['deepseek-v4-flash'] }, routes: {} })
  const tree = p.render()
  const input = idInput(tree)
  assert.ok(input, '未找到新路由 ID 输入框')
  assert.equal(input.props.role, 'combobox')
  assert.equal(input.props['aria-controls'], 'dsh-mr-idlist')
  assert.equal(input.props['aria-haspopup'], 'listbox')
  assert.equal(input.props['aria-autocomplete'], 'list')
  assert.equal(input.props['aria-expanded'], false)
  assert.equal(input.props['aria-activedescendant'], undefined)
  assert.equal(input.props.value, '')
  assert.equal(input.props.placeholder, '输入已有模型名自动完成，如 deepseek-v4-flash')
  assert.equal(idList(tree), undefined, '收起时不渲染候选列表')
  assert.equal(addBtn(tree).props.disabled, true, '空输入时添加按钮禁用')
})

test('panel: 聚焦弹出候选，按供应商数量降序、同数量按字母序', async () => {
  const catalog = {
    bailian: ['claude-sonnet-4.5', 'deepseek-v4-flash'],
    volcengine: ['deepseek-v4-flash', 'deepseek-r1'],
    openai: ['gpt-5'],
  }
  const p = await bootPanel({ catalog, routes: {} })
  const tree = openIdBox(p)
  const input = idInput(tree)
  assert.equal(input.props['aria-expanded'], true)
  const list = idList(tree)
  assert.equal(list.type, 'ul')
  assert.equal(list.props.role, 'listbox')
  const items = optItems(tree)
  assert.deepEqual(items.map(idOf), ['deepseek-v4-flash', 'claude-sonnet-4.5', 'deepseek-r1', 'gpt-5'])
  assert.deepEqual(items.map((n) => n.props.id), [
    'dsh-mr-iditem-0', 'dsh-mr-iditem-1', 'dsh-mr-iditem-2', 'dsh-mr-iditem-3',
  ])
  assert.deepEqual(items.map((n) => n.props.className), [
    'dsh-mr-iditem is-active', 'dsh-mr-iditem', 'dsh-mr-iditem', 'dsh-mr-iditem',
  ])
  assert.deepEqual(items.map((n) => n.props['aria-selected']), [true, false, false, false])
  assert.equal(input.props['aria-activedescendant'], 'dsh-mr-iditem-0')
  // 多供应商候选带家数提示
  assert.match(items[0].props.title, /2/)
  assert.equal(items[0].props['aria-selected'], true)
})

test('panel: 输入过滤候选，↑↓ 移动高亮，Enter 只填入不创建路由', async () => {
  const catalog = { bailian: ['claude-sonnet-4.5'], volcengine: ['deepseek-v4-flash'] }
  const p = await bootPanel({ catalog, routes: {} })
  let tree = openIdBox(p)
  let input = idInput(tree)
  type(input, 'claude')
  tree = p.render()
  input = idInput(tree)
  assert.equal(input.props.value, 'claude')
  let items = optItems(tree)
  assert.deepEqual(items.map(idOf), ['claude-sonnet-4.5'])
  assert.equal(items[0].props['aria-selected'], true)
  assert.equal(input.props['aria-activedescendant'], 'dsh-mr-iditem-0')

  // 只剩一条时 ↓ 循环回自身，且阻止默认行为（不滚动、不移动光标）
  assert.equal(press(input, 'ArrowDown'), true)
  tree = p.render()
  input = idInput(tree)
  assert.equal(input.props['aria-activedescendant'], 'dsh-mr-iditem-0')

  assert.equal(press(input, 'Enter'), true)
  tree = p.render()
  input = idInput(tree)
  assert.equal(input.props.value, 'claude-sonnet-4.5')
  assert.equal(input.props['aria-expanded'], false)
  assert.equal(idList(tree), undefined)
  assert.equal(addBtn(tree).props.disabled, false, '填入后可用')
  assert.deepEqual(routeIds(tree), [], '第一次回车不应创建路由')
})

test('panel: 填入后再次回车创建路由并清空输入', async () => {
  const catalog = { bailian: ['claude-sonnet-4.5'], volcengine: ['deepseek-v4-flash'] }
  const p = await bootPanel({ catalog, routes: {} })
  let tree = openIdBox(p)
  type(idInput(tree), 'claude')
  tree = p.render()
  const input = idInput(tree)
  press(input, 'Enter')                       // 填入候选名
  assert.equal(press(idInput(p.render()), 'Enter'), false)
  tree = p.render()
  assert.deepEqual(routeIds(tree), ['claude-sonnet-4.5'])
  const again = idInput(tree)
  assert.equal(again.props.value, '')
  assert.equal(again.props['aria-expanded'], false)
  assert.equal(addBtn(tree).props.disabled, true, '清空后重新禁用')
})

test('panel: 已存在的路由 ID 标记为已占用，添加按钮禁用并说明原因', async () => {
  const existing = { 'claude-sonnet-4.5': { tier1: [], tier2: [], tier3: [] } }
  const p = await bootPanel({ catalog: { bailian: ['claude-sonnet-4.5'] }, routes: existing })
  let tree = openIdBox(p)
  const taken = optItems(tree)[0]
  assert.equal(idOf(taken), 'claude-sonnet-4.5')
  assert.match(taken.props.className, /is-taken/)
  assert.match(taken.props.className, /is-active/)

  // 手输同一个名字同样禁用，并给出原因
  type(idInput(tree), 'claude-sonnet-4.5')
  tree = p.render()
  const btn = addBtn(tree)
  assert.equal(btn.props.disabled, true)
  assert.equal(btn.props.title, '该统一模型 ID 已存在')
  // 回车也不会创建重复路由
  press(idInput(tree), 'Enter')
  assert.deepEqual(routeIds(p.render()), ['claude-sonnet-4.5'])
})

test('panel: Esc 与 Tab 都关闭弹层，但保留已输入内容', async () => {
  const p = await bootPanel({ catalog: { volcengine: ['deepseek-v4-flash'] }, routes: {} })
  let tree = openIdBox(p)
  type(idInput(tree), 'deepseek')
  tree = p.render()
  let input = idInput(tree)
  assert.ok(idList(tree))
  assert.equal(press(input, 'Escape'), false)
  tree = p.render()
  input = idInput(tree)
  assert.equal(input.props['aria-expanded'], false)
  assert.equal(idList(tree), undefined)
  assert.equal(input.props.value, 'deepseek')

  // 重新打开后 Tab 同样关闭
  input.props.onFocus()
  tree = p.render()
  input = idInput(tree)
  assert.ok(idList(tree))
  assert.equal(press(input, 'Tab'), false)
  tree = p.render()
  input = idInput(tree)
  assert.equal(input.props['aria-expanded'], false)
  assert.equal(input.props.value, 'deepseek')
  assert.deepEqual(routeIds(tree), [])
})

test('panel: 点击候选项即填入，点击行内文本也能命中', async () => {
  const catalog = { openai: ['gpt-5'], bailian: ['claude-sonnet-4.5'] }
  const p = await bootPanel({ catalog, routes: {} })
  let tree = openIdBox(p)
  const item = optItems(tree).find((n) => idOf(n) === 'gpt-5')
  item.props.onClick()
  tree = p.render()
  const input = idInput(tree)
  assert.equal(input.props.value, 'gpt-5')
  assert.equal(input.props['aria-expanded'], false)
  assert.equal(addBtn(tree).props.disabled, false)
})
