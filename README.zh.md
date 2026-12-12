# Saylo

[English](README.md) | [한국어](README.ko.md) | [Español](README.es.md) | **中文** | [Français](README.fr.md) | [हिन्दी](README.hi.md)

在 Vite 中实时更新 i18n 文案，不丢失 DOM 或表单状态。

Saylo 会在开发期间编辑本地化 JSON 文件时原地更新翻译文本——无需模块失效、组件重新挂载或页面刷新。输入框内容、焦点、滚动位置和已打开的弹窗都会保持原样。

- **保留状态的实时更新**：在开发服务器上校验已编辑的词条目录，并将不可变快照推送给订阅者。
- **类型安全的 ICU 消息**：根据基准语言生成 `AppSchema`（`.d.ts`），并在构建时校验翻译参数。
- **框架适配器与 SSR**：为 React 19、Svelte 5 和 Vue 3 提供原生绑定，并支持按请求 SSR、水合保护以及 Nuxt 4 试点支持。
- **生产构建与翻译工作流**：支持按需裁剪未使用键、懒加载词条分块、HTTP 词条目录发布、PO/XLIFF 2.0 交换以及本地审校界面。

## 快速开始

### 1. 安装

```sh
npm install @0disoft/saylo-core @0disoft/saylo-react
npm install -D @0disoft/saylo-vite @0disoft/saylo-typegen
```

对于 Svelte 5 或 Vue 3，请改用 `@0disoft/saylo-svelte` 或 `@0disoft/saylo-vue`，并确保所有已安装的 `@0disoft/saylo-*` 包版本一致。

> [!TIP]
> 安装 `@0disoft/saylo-typegen` 后，可自动将 Saylo 接入现有的 Vite 项目：
> ```sh
> npx --no-install saylo init --base-locale zh
> npx --no-install saylo init --base-locale zh --apply
> ```
> 详见 [init 指南](docs/init.md)（或 [React](docs/init-react.md) 与 [SvelteKit](docs/init-sveltekit.md) 预设）。

### 2. 添加语言词条目录

将词条目录保存为 `locales/<locale>/<namespace>.json`（例如 `locales/zh/demo.json` 和 `locales/en/demo.json`）：

```json
{
  "heading": "设置",
  "greeting": "你好，{name}",
  "items": "{count, plural, other {# 项}}"
}
```

### 3. 配置 Vite

```js
// vite.config.mjs
import { defineConfig } from 'vite';
import saylo from '@0disoft/saylo-vite';

export default defineConfig({
  plugins: [
    saylo({
      localesDir: 'locales',
      baseLocale: 'zh',
      typegen: { outFile: 'generated.d.ts' },
    }),
  ],
});
```

在 `tsconfig.json` 的 `compilerOptions.types` 中添加 `@0disoft/saylo-vite/virtual`，以获取 `virtual:saylo` 模块的类型支持。

### 4. 接入应用

```tsx
import { createRoot } from 'react-dom/client';
import { createStore } from '@0disoft/saylo-core';
import { createSayloReact } from '@0disoft/saylo-react';
import { connectDev } from '@0disoft/saylo-vite/client';
import { initialCatalogs, baseLocale, initialLocale, timeZone } from 'virtual:saylo';
import type { AppSchema } from './generated';

const store = createStore<AppSchema>({ baseLocale, locale: initialLocale, catalogs: initialCatalogs, timeZone });
const { SayloProvider, useI18n } = createSayloReact<AppSchema>();

function App() {
  const { t, locale, setLocale } = useI18n();
  return (
    <>
      <h1>{t('demo:heading')}</h1>
      <p>{t('demo:items', { count: 3 })}</p>
      <button onClick={() => setLocale(locale === 'zh' ? 'en' : 'zh')}>切换语言</button>
    </>
  );
}

createRoot(document.getElementById('root')!).render(
  <SayloProvider instance={store}>
    <App />
  </SayloProvider>,
);
connectDev(store);
```

在 `vite` 运行时编辑 `locales/zh/demo.json`——文案会立即更新，同时输入框和已打开的弹窗状态保持不变。

## 核心概念

- **即时加载 vs. 懒加载**：`virtual:saylo` 会将所有词条目录打包进 `createStore`；`virtual:saylo/lazy` 使用 `createI18n` 仅加载初始命名空间，并在需要时按需获取其他语言或命名空间。
- **开发期错误隔离**：无效的 JSON、损坏的 ICU 语法或参数不匹配会在开发环境中被隔离，屏幕保留上一份有效文案并显示逐文件诊断信息。可选的 [开发期 Schema 恢复](docs/dev-schema-recovery.md) 还可在删除键或新增必填参数期间保留文案。
- **生产环境选择性构建**：向 `@0disoft/saylo-vite` 传入 `includeKeys`（手动列表或 `{ from: ['src'] }` 静态分析），从生产包中裁剪未使用的消息。

## 包列表

| 包 | 职责 | npm | 文档 |
| --- | --- | --- | --- |
| `@0disoft/saylo-core` | 解析器、Schema 校验器、eager/lazy store、SSR 启动编解码器 | [npm](https://www.npmjs.com/package/@0disoft/saylo-core) | [README](packages/core/README.md) |
| `@0disoft/saylo-react` | React 19 Provider、`useI18n`、选择器 Hook、`renderRichText` | [npm](https://www.npmjs.com/package/@0disoft/saylo-react) | [README](packages/react/README.md) |
| `@0disoft/saylo-svelte` | Svelte 5 store、上下文辅助工具、选择器 store、`<RichText>` | [npm](https://www.npmjs.com/package/@0disoft/saylo-svelte) | [README](packages/svelte/README.md) |
| `@0disoft/saylo-vue` | Vue 3 插件、`provideI18n`/`useI18n`、选择器、`renderRichText` | [npm](https://www.npmjs.com/package/@0disoft/saylo-vue) | [README](packages/vue/README.md) |
| `@0disoft/saylo-typegen` | `AppSchema` 生成器与 `saylo` 词条目录及翻译 CLI | [npm](https://www.npmjs.com/package/@0disoft/saylo-typegen) | [README](packages/typegen/README.md) |
| `@0disoft/saylo-vite` | Vite 8 插件、HMR 实时桥接、选择性构建、SSR 辅助工具 | [npm](https://www.npmjs.com/package/@0disoft/saylo-vite) | [README](packages/vite/README.md) |

## 文档

### 入门指南

- [Vanilla JS / TS](docs/getting-started.md) · [纯 npm 示例](examples/npm/README.md)
- [React 19](docs/getting-started-react.md) · [Svelte 5](docs/getting-started-svelte.md) · [Vue 3](docs/getting-started-vue.md)
- [SvelteKit SSR](docs/getting-started-sveltekit.md) · [静态 Astro 与 SvelteKit](docs/static-sites.md) · [Nuxt 4 SSR 试点](examples/nuxt/README.md)

### 工作流与特性

- **升级迁移**：[从 0.x 迁移到 1.x](docs/migration-1.0.md) · [i18next 迁移](docs/migration.md) · [目录结构迁移](docs/migration-directory.md)
- **翻译运维**：[PO 交换](docs/translation-po.md) · [XLIFF 2.0 交换](docs/translation-xliff.md) · [变更驱动审校](docs/translation-review-report.md) · [本地审校界面](docs/local-review.md) · [审校者元数据](docs/translation-metadata.md)
- **运行时与构建**：[回退链](docs/fallback-chains.md) · [严格富文本类型](docs/rich-text-types.md) · [伪本地化](docs/pseudo-localization.md) · [生产目录压缩](docs/production-catalogs.md) · [HTTP 词条目录发布](docs/http-catalog-releases.md) · [缓存预算](docs/cache-budgets.md)

### 架构与发布

- [文档索引](docs/README.md) — 完整规范、决策日志与基准测试
- [产品与范围](docs/01-product-and-scope.md) · [架构](docs/02-architecture.md) · [更新协议](docs/08-update-protocol.md)
- [最新发布说明 (1.59.0)](releases/1.59.0.md) · [发布流程](docs/09-release.md)

## 本地开发

需要 Node.js 24.x。

```sh
npm install
npm run check      # 构建工作区、运行测试、检查使用方类型
npm run dev        # 运行 Vanilla 实时编辑演示
npm run dev:react  # 运行 React 实时编辑演示
npm run dev:svelte # 运行 Svelte 实时编辑演示
npm run dev:vue    # 运行 Vue 实时编辑演示
```

## 支持、安全与许可证

- 问题、缺陷与功能请求：[SUPPORT.md](SUPPORT.md)
- 安全漏洞报告：[SECURITY.md](SECURITY.md)
- 许可证：[Apache-2.0](LICENSE)
