# Saylo

[English](README.md) | **한국어** | [Español](README.es.md) | [中文](README.zh.md) | [Français](README.fr.md) | [हिन्दी](README.hi.md)

DOM과 폼 상태를 유지하면서 Vite 개발 서버의 번역 문구 수정을 화면에 즉시 반영하는 i18n 라이브러리입니다.

로케일 JSON 파일을 저장하면 앱 모듈을 다시 불러오거나 컴포넌트를 리마운트하지 않고 텍스트만 제자리에서 교체합니다. 입력 중인 폼 값, 포커스, 스크롤 위치, 열린 모달이 그대로 유지됩니다.

- **상태 보존 라이브 업데이트**: 개발 서버에서 변경된 카탈로그를 검증한 뒤 불변 스냅샷만 구독자에게 전달합니다.
- **타입 안전한 ICU 메시지**: 기준 로케일(base locale)로부터 `AppSchema`(`.d.ts`)를 자동 생성하고 빌드 시 인자 계약을 검사합니다.
- **프레임워크 어댑터 및 SSR**: React 19, Svelte 5, Vue 3 바인딩과 요청 단위 SSR, hydration 보호, Nuxt 4 파일럿을 지원합니다.
- **프로덕션·번역 워크플로우**: 사용 키만 남기는 selective build, 지연 로딩 청크, HTTP 카탈로그 배포, PO/XLIFF 2.0 교환, 로컬 리뷰 UI를 제공합니다.

[v2.30~2.39 증분 빌드, 라우트 자산, 배포 작업 및 실제 화면 검수 안내](releases/2.39.0.md)

[v2.20~2.29 라우트 분할, 템플릿 전환 및 배포 복구 안내](releases/2.29.0.md)

[v2.10~2.19 개발·배포 및 보존 관리 안내](releases/2.19.0.md)

## v2 영구 메시지 ID

`/v2` API와 배포 절차는 [v2 전환 안내](releases/2.9.0.md)를 참고하세요. 아래 문자열 키 예제는 기존 진입점을 사용합니다.

## 빠른 시작

### 1. 설치

```sh
npm install @0disoft/saylo-core @0disoft/saylo-react
npm install -D @0disoft/saylo-vite @0disoft/saylo-typegen
```

Svelte 5나 Vue 3를 사용한다면 `@0disoft/saylo-svelte` 또는 `@0disoft/saylo-vue`를 설치하세요. 설치하는 `@0disoft/saylo-*` 패키지는 모두 같은 버전으로 맞춰야 합니다.

> [!TIP]
> `@0disoft/saylo-typegen`을 설치한 뒤 아래 CLI를 실행하면 기존 Vite 프로젝트에 자동으로 연결할 수 있습니다.
> ```sh
> npx --no-install saylo init --base-locale ko
> npx --no-install saylo init --base-locale ko --apply
> ```
> 자세한 내용은 [init 가이드](docs/init.md)([React 프리셋](docs/init-react.md), [SvelteKit 프리셋](docs/init-sveltekit.md))를 참고하세요.

### 2. 카탈로그 파일 작성

카탈로그는 `locales/<locale>/<namespace>.json` 경로에 둡니다(예: `locales/ko/demo.json`, `locales/en/demo.json`):

```json
{
  "heading": "설정",
  "greeting": "안녕하세요, {name}님",
  "items": "{count, number}개"
}
```

### 3. Vite 설정

```js
// vite.config.mjs
import { defineConfig } from 'vite';
import saylo from '@0disoft/saylo-vite';

export default defineConfig({
  plugins: [
    saylo({
      localesDir: 'locales',
      baseLocale: 'ko',
      typegen: { outFile: 'generated.d.ts' },
    }),
  ],
});
```

`virtual:saylo` 모듈 타입을 인식하려면 `tsconfig.json`의 `compilerOptions.types`에 `@0disoft/saylo-vite/virtual`을 추가하세요.

### 4. 앱에 연결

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
      <button onClick={() => setLocale(locale === 'ko' ? 'en' : 'ko')}>언어 전환</button>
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

개발 서버가 켜진 상태에서 `locales/ko/demo.json`을 수정해 저장하면 입력창이나 모달 상태가 초기화되지 않고 문구만 즉시 바뀝니다.

## 핵심 개념

- **Eager vs. Lazy 로딩**: `virtual:saylo`는 전체 카탈로그를 `createStore`에 한 번에 올립니다. `virtual:saylo/lazy`는 `createI18n`으로 초기 네임스페이스만 로드하고 나머지 로케일과 네임스페이스를 필요할 때 가져옵니다.
- **개발 중 오류 격리**: JSON 문법 오류, 잘못된 ICU 구문, 인자 타입 불일치는 개발 서버가 격리해 직전 정상 문구를 화면에 유지하고 파일별 진단을 보고합니다. 키 삭제나 필수 인자 추가 중에도 직전 문구를 유지하려면 선택 옵션인 [개발 스키마 복구](docs/dev-schema-recovery.md)를 켜면 됩니다.
- **프로덕션 선택 빌드**: `@0disoft/saylo-vite`의 `includeKeys` 옵션(직접 배열 지정 또는 `{ from: ['src'] }` 정적 분석)으로 실제 사용하는 키만 번들에 남길 수 있습니다.

## 패키지 구성

| 패키지 | 역할 | npm | 문서 |
| --- | --- | --- | --- |
| `@0disoft/saylo-core` | 파서, 스키마 검증기, eager/lazy 스토어, SSR 부트 코덱 | [npm](https://www.npmjs.com/package/@0disoft/saylo-core) | [README](packages/core/README.md) |
| `@0disoft/saylo-react` | React 19 Provider, `useI18n`, 셀렉터 훅, `renderRichText` | [npm](https://www.npmjs.com/package/@0disoft/saylo-react) | [README](packages/react/README.md) |
| `@0disoft/saylo-svelte` | Svelte 5 스토어, 컨텍스트 헬퍼, 셀렉터, `<RichText>` | [npm](https://www.npmjs.com/package/@0disoft/saylo-svelte) | [README](packages/svelte/README.md) |
| `@0disoft/saylo-vue` | Vue 3 플러그인, `provideI18n`/`useI18n`, 셀렉터, `renderRichText` | [npm](https://www.npmjs.com/package/@0disoft/saylo-vue) | [README](packages/vue/README.md) |
| `@0disoft/saylo-typegen` | `AppSchema` 생성기 및 `saylo` 카탈로그·번역 CLI | [npm](https://www.npmjs.com/package/@0disoft/saylo-typegen) | [README](packages/typegen/README.md) |
| `@0disoft/saylo-vite` | Vite 8 플러그인, HMR 라이브 연결, 선택 빌드, SSR 헬퍼 | [npm](https://www.npmjs.com/package/@0disoft/saylo-vite) | [README](packages/vite/README.md) |

## 문서 안내

### 시작하기

- [Vanilla JS / TS](docs/getting-started.md) · [npm 단독 예제](examples/npm/README.md)
- [React 19](docs/getting-started-react.md) · [Svelte 5](docs/getting-started-svelte.md) · [Vue 3](docs/getting-started-vue.md)
- [SvelteKit SSR](docs/getting-started-sveltekit.md) · [Astro & SvelteKit 정적 사이트](docs/static-sites.md) · [Nuxt 4 SSR 파일럿](examples/nuxt/README.md)

### 워크플로우 및 기능

- **마이그레이션**: [0.x → 1.x 업그레이드](docs/migration-1.0.md) · [i18next 마이그레이션](docs/migration.md) · [디렉터리 구조 마이그레이션](docs/migration-directory.md)
- **번역 운영**: [PO 교환](docs/translation-po.md) · [XLIFF 2.0 교환](docs/translation-xliff.md) · [변경 기반 리뷰 리포트](docs/translation-review-report.md) · [로컬 리뷰 UI](docs/local-review.md) · [리뷰어 메타데이터](docs/translation-metadata.md)
- **런타임 및 빌드**: [폴백 체인](docs/fallback-chains.md) · [엄격한 리치 텍스트 타입](docs/rich-text-types.md) · [유사 현지화(Pseudo-localization)](docs/pseudo-localization.md) · [프로덕션 카탈로그 압축](docs/production-catalogs.md) · [HTTP 카탈로그 배포](docs/http-catalog-releases.md) · [캐시 예산](docs/cache-budgets.md)

### 아키텍처 및 릴리스

- [전체 문서 색인](docs/README.md) — 설계 문서, 의사결정 로그, 벤치마크
- [제품 및 범위](docs/01-product-and-scope.md) · [아키텍처](docs/02-architecture.md) · [업데이트 프로토콜](docs/08-update-protocol.md)
- [최신 릴리스 노트 (1.59.0)](releases/1.59.0.md) · [릴리스 절차](docs/09-release.md)

## 로컬 개발

Node.js 24.x 환경이 필요합니다.

```sh
npm install
npm run check      # 워크스페이스 빌드, 테스트, 소비자 타입 검사
npm run dev        # Vanilla 라이브 편집 데모
npm run dev:react  # React 라이브 편집 데모
npm run dev:svelte # Svelte 라이브 편집 데모
npm run dev:vue    # Vue 라이브 편집 데모
```

## 지원, 보안 및 라이선스

- 문의, 버그 제보, 기능 제안: [SUPPORT.md](SUPPORT.md)
- 보안 취약점 비공개 제보: [SECURITY.md](SECURITY.md)
- 라이선스: [Apache-2.0](LICENSE)
