/**
 * 运行时 fetch 提供器（修真机 CORS 修复）。
 *
 * 根因：Tauri webview 强制 CORS。newapi-client 真实读路径跨域调用户实例 `/api/*`（带 Authorization +
 * New-Api-User 自定义头）会触发 CORS 预检，用户实例不给 app 源回 CORS 头 → webview `fetch` 抛
 * "network request failed"。
 *
 * 修复：Tauri 运行时返回 `@tauri-apps/plugin-http` 的 `fetch`——请求由 **Rust 侧**发出、不受 webview 同源/CORS
 * 策略约束（绕过预检）。非 Tauri 运行时（浏览器 dev / 测试）返回 `globalThis.fetch`，保持注入 fake / 真实
 * 浏览器 fetch 的既有行为。
 *
 * 静态 import（非动态）：缺包时在 `tsc && vite build` 期即暴露解析失败（沿用 opener 既有约定，构建期暴露优于
 * 运行时静默回退）。模块顶层仅**绑定** `tauriFetch`，**不调用**——浏览器/测试加载本模块无副作用，只有真在
 * Tauri 运行时才会把它作为 fetch 返回并调用。
 *
 * 签名：返回 `DeployNewApiFetch`（= 全局 `fetch` 类型），可直接喂给 `DeployNewApiClient`/`ReadSnapshotInput`
 * 的 `fetch` 注入口；plugin-http 的 `fetch` 与 WHATWG `fetch` 接口兼容。
 *
 * 安全：本模块只决定「用哪个 transport」，不碰请求构造/头/明文。token 明文的瞬时生命周期仍完全在
 * newapi-client 入口内；plugin-http 的请求头同样经 client 既有脱敏，无新增明文落点。
 */

import { fetch as tauriFetch } from "@tauri-apps/plugin-http";
import type { DeployNewApiFetch } from "./deployNewApiClient";
import { isTauriRuntime } from "./runtime";

/**
 * 解析当前运行时应使用的 fetch 实现。
 * - Tauri 运行时：plugin-http 的 `fetch`（Rust 侧发请求，绕过 webview CORS）。
 * - 否则（浏览器 dev / 测试）：`globalThis.fetch`（注入 fake 或真实浏览器 fetch）。
 */
export const resolveRuntimeFetch = (): DeployNewApiFetch =>
  isTauriRuntime() ? (tauriFetch as DeployNewApiFetch) : globalThis.fetch.bind(globalThis);
