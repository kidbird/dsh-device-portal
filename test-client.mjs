// Client 面自检：在 Node 里加载 client.js，用最小 React 垫片执行 apply 并渲染组件。
// 目的：捕获「组件一渲染就抛错」这类只在浏览器里才暴露的问题。
//
// 用法：ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" test-client.mjs

import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

/** 递归展开函数组件，模拟 React 的渲染过程（垫片本身不调用组件函数）。 */
function expand(node) {
  if (node === null || node === undefined || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(expand)
  if (typeof node.type === 'function') return expand(node.type({ ...node.props }))
  return { ...node, children: (node.children ?? []).map(expand).flat() }
}

let pass = 0
let fail = 0
function check(label, condition, detail = '') {
  if (condition) { pass += 1; console.log(`PASS  ${label}`) }
  else { fail += 1; console.log(`FAIL  ${label}${detail === '' ? '' : ` — ${detail}`}`) }
}

// ---------------------------------------------------------------- React 垫片

/** 渲染成可检查的普通对象树。 */
function createElement(type, props, ...children) {
  return { type, props: props ?? {}, children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false) }
}

const React = {
  createElement,
  useState(initial) {
    const value = typeof initial === 'function' ? initial() : initial
    return [value, () => {}]
  },
  useEffect() {},
  useCallback(fn) { return fn },
  useMemo(fn) { return fn() },
  useRef(initial) { return { current: initial } },
}

// ---------------------------------------------------------------- 加载 client.js

const source = readFileSync(join(here, 'client.js'), 'utf8')

let loaded = null
const registered = { sidebar: null, main: null }
const localeCalls = []

globalThis.window = {
  __ModuleLoader__: {
    load({ id, factory }) {
      const require = (name) => {
        if (name === 'react') return React
        throw new Error(`unexpected require(${JSON.stringify(name)})`)
      }
      loaded = { id, module: factory(require) }
    },
  },
}

// 直接执行源码（它是普通脚本，不是 ESM）
const run = new Function('window', source)
run(globalThis.window)

check('模块 id 正确', loaded?.id === 'dsh-device-portal', String(loaded?.id))
check('导出 apply', typeof loaded?.module?.apply === 'function')
check('声明 inject', Array.isArray(loaded?.module?.inject) && loaded.module.inject.includes('slots'), JSON.stringify(loaded?.module?.inject))

// ---------------------------------------------------------------- fake ctx

const ctx = {
  effect(fn) { const d = fn(); return () => { if (typeof d === 'function') d() } },
  locale: {
    register(ns, dicts) {
      localeCalls.push({ ns, langs: Object.keys(dicts) })
      check('注册了三种语言以外的必需语言', dicts.zh !== undefined && dicts.en !== undefined, JSON.stringify(Object.keys(dicts)))
    },
    bind() { return (key) => key },
  },
  slots: {
    inject(key, callback) {
      const dispose = callback()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    register(options, Component) {
      const name = options.name
      if (name === 'sidebar.panellist') registered.sidebar = { options, Component }
      if (name === 'main') registered.main = { options, Component }
      return () => {}
    },
  },
}

loaded.module.apply(ctx)

check('注册了侧栏图标', registered.sidebar !== null)
check('侧栏 id 为 device-portal', registered.sidebar?.options?.id === 'device-portal', String(registered.sidebar?.options?.id))
check('注册了主面板', registered.main !== null)
check('主面板 key 与侧栏 id 一致',
  registered.main?.options?.key === registered.sidebar?.options?.id,
  `${registered.main?.options?.key} vs ${registered.sidebar?.options?.id}`)
check('侧栏图标是组件', typeof registered.sidebar?.Component === 'function')
check('主面板是组件', typeof registered.main?.Component === 'function')

// ---------------------------------------------------------------- 渲染

console.log('\n=== 渲染图标 ===')
try {
  const tree = registered.sidebar.Component({ size: 20, active: false })
  check('图标渲染无异常', tree !== null && tree.type === 'svg', String(tree?.type))
  check('图标带 aria-hidden', tree.props['aria-hidden'] === true)
  check('图标 viewBox 存在', tree.props.viewBox === '0 0 24 24')
} catch (error) {
  check('图标渲染无异常', false, String(error?.message ?? error))
}

console.log('\n=== 渲染面板 ===')
const fakeTranslate = (key) => `t:${key}`
try {
  const tree = registered.main.Component({ t: fakeTranslate })
  check('面板渲染无异常', tree !== null && tree.type === 'div')
  check('面板使用 dsp-root 类名', tree.props.className === 'dsp-root', String(tree.props.className))

  // 递归收集所有文本，确认关键文案进入渲染树
  const texts = []
  const walk = (node) => {
    if (node === null || node === undefined || typeof node !== 'object') {
      if (typeof node === 'string' || typeof node === 'number') texts.push(String(node))
      return
    }
    if (Array.isArray(node)) { node.forEach(walk); return }
    if (node.props?.value !== undefined) texts.push(String(node.props.value))
    ;(node.children ?? []).forEach(walk)
  }
  walk(tree)

  const joined = texts.join(' | ')
  check('渲染出面板标题', texts.includes('t:panelTitle'), joined.slice(0, 200))
  check('渲染出本机选项', texts.includes('t:localDevice'), joined.slice(0, 200))
  check('渲染出添加按钮', texts.includes('t:addDevice'), joined.slice(0, 200))
  check('渲染出空态提示', texts.includes('t:panelEmpty'), joined.slice(0, 200))
  check('渲染出四个输入框', (() => { let n = 0; const c = (x) => { if (x === null || typeof x !== 'object') return; if (Array.isArray(x)) return x.forEach(c); if (x.type === 'input') n += 1; (x.children ?? []).forEach(c) }; c(tree); return n === 4 })(), joined.slice(0, 200))

  // 平台图标：本机默认 darwin，应渲染出苹果轮廓
  const rendered = expand(tree)
  const svgPaths = []
  const collect = (node) => {
    if (node === null || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(collect)
    if (node.type === 'path' && typeof node.props?.d === 'string') svgPaths.push(node.props.d)
    ;(node.children ?? []).forEach(collect)
  }
  collect(rendered)
  check('画出了苹果图标', svgPaths.some((d) => d.startsWith('M17.05')), `共 ${svgPaths.length} 条 path`)
  check('设备芯片只有图标', (() => {
    let chip = null
    const find = (node) => {
      if (node === null || typeof node !== 'object' || chip !== null) return
      if (Array.isArray(node)) return node.forEach(find)
      if (node.props?.className === 'dsp-chip') { chip = node; return }
      ;(node.children ?? []).forEach(find)
    }
    find(rendered)
    if (chip === null) return false
    const texts = (chip.children ?? []).filter((c) => typeof c === 'string')
    return texts.length === 0 && typeof chip.props.title === 'string' && chip.props.title.length > 0
  })())
} catch (error) {
  check('面板渲染无异常', false, String(error?.message ?? error))
}

console.log('\n=== 语言包 ===')
check('只注册了一个命名空间', localeCalls.length === 1, JSON.stringify(localeCalls.map((c) => c.ns)))

console.log(`\n结果：${pass} passed, ${fail} failed`)
process.exitCode = fail === 0 ? 0 : 1
