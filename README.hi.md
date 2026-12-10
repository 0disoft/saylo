# Saylo

[English](README.md) | [한국어](README.ko.md) | [Español](README.es.md) | [中文](README.zh.md) | [Français](README.fr.md) | **हिन्दी**

DOM या फ़ॉर्म की स्थिति खोए बिना Vite में लाइव i18n कॉपी अपडेट।

जब आप डेवलपमेंट के दौरान लोकैल JSON फ़ाइलें संपादित करते हैं, तो Saylo अनुवादित टेक्स्ट को सीधे उसी स्थान पर अपडेट करता है—बिना मॉड्यूल अमान्यकरण, कॉम्पोनेंट रीमाउंट या पेज रीलोड के। इनपुट, फ़ोकस, स्क्रॉल स्थिति और खुले हुए मोडल जस के तस रहते हैं।

- **स्थिति-संरक्षित लाइव अपडेट**: डेव सर्वर पर संपादित कैटलॉग को सत्यापित करता है और सब्सक्राइबर्स को अपरिवर्तनीय स्नैपशॉट भेजता है।
- **टाइप-सेफ़ ICU संदेश**: आपके बेस लोकैल से `AppSchema` (`.d.ts`) जनरेट करता है और बिल्ड समय पर अनुवाद आर्ग्यूमेंट्स को सत्यापित करता है।
- **फ़्रेमवर्क अडैप्टर और SSR**: React 19, Svelte 5 और Vue 3 के लिए प्रथम-श्रेणी बाइंडिंग्स, साथ ही प्रति-अनुरोध SSR, हाइड्रेशन गार्ड और Nuxt 4 पायलट।
- **प्रोडक्शन और अनुवाद वर्कफ़्लो**: चयनात्मक की प्रूनिंग, लेज़ी कैटलॉग चंक्स, HTTP कैटलॉग रिलीज़, PO/XLIFF 2.0 एक्सचेंज और लोकल रिव्यू UI।

## त्वरित शुरुआत

### 1. इंस्टॉल करें

```sh
npm install @0disoft/saylo-core @0disoft/saylo-react
npm install -D @0disoft/saylo-vite @0disoft/saylo-typegen
```

Svelte 5 या Vue 3 के लिए `@0disoft/saylo-svelte` या `@0disoft/saylo-vue` का उपयोग करें, और सभी इंस्टॉल किए गए `@0disoft/saylo-*` पैकेज को एक ही संस्करण पर रखें।

> [!TIP]
> `@0disoft/saylo-typegen` इंस्टॉल होने के बाद, आप किसी मौजूदा Vite प्रोजेक्ट में Saylo को स्वचालित रूप से जोड़ सकते हैं:
> ```sh
> npx --no-install saylo init --base-locale hi
> npx --no-install saylo init --base-locale hi --apply
> ```
> [init गाइड](docs/init.md) (या [React](docs/init-react.md) और [SvelteKit](docs/init-sveltekit.md) प्रीसेट) देखें।

### 2. लोकैल कैटलॉग जोड़ें

कैटलॉग को `locales/<locale>/<namespace>.json` के रूप में सहेजें (उदाहरण के लिए, `locales/hi/demo.json` और `locales/en/demo.json`):

```json
{
  "heading": "सेटिंग्स",
  "greeting": "नमस्ते, {name}",
  "items": "{count, plural, one {# आइटम} other {# आइटम}}"
}
```

### 3. Vite कॉन्फ़िगर करें

```js
// vite.config.mjs
import { defineConfig } from 'vite';
import saylo from '@0disoft/saylo-vite';

export default defineConfig({
  plugins: [
    saylo({
      localesDir: 'locales',
      baseLocale: 'hi',
      typegen: { outFile: 'generated.d.ts' },
    }),
  ],
});
```

`virtual:saylo` मॉड्यूल टाइप्स के लिए `tsconfig.json` में `compilerOptions.types` में `@0disoft/saylo-vite/virtual` जोड़ें।

### 4. अपना ऐप कनेक्ट करें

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
      <button onClick={() => setLocale(locale === 'hi' ? 'en' : 'hi')}>भाषा बदलें</button>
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

`vite` चलते समय `locales/hi/demo.json` संपादित करें—टेक्स्ट तुरंत अपडेट हो जाता है जबकि इनपुट और खुले मोडल अपनी स्थिति बनाए रखते हैं।

## मुख्य अवधारणाएँ

- **ईगर बनाम लेज़ी लोडिंग**: `virtual:saylo` सभी कैटलॉग को `createStore` में बंडल करता है; `virtual:saylo/lazy` `createI18n` के साथ केवल शुरुआती नेमस्पेस लोड करता है और अतिरिक्त लोकैल या नेमस्पेस आवश्यकता पड़ने पर लाता है।
- **डेव त्रुटि अलगाव**: अमान्य JSON, टूटी हुई ICU सिंटैक्स या असंगत आर्ग्यूमेंट्स को डेवलपमेंट में अलग रखा जाता है ताकि अंतिम मान्य कॉपी प्रति-फ़ाइल डायग्नोस्टिक्स के साथ स्क्रीन पर बनी रहे। वैकल्पिक [डेव स्कीमा रिकवरी](docs/dev-schema-recovery.md) की हटाने या आवश्यक आर्ग्यूमेंट जोड़ने के दौरान भी कॉपी को सुरक्षित रखती है।
- **चयनात्मक प्रोडक्शन बिल्ड**: प्रोडक्शन बंडल से अप्रयुक्त संदेशों को हटाने के लिए `@0disoft/saylo-vite` को `includeKeys` (मैनुअल सूची या `{ from: ['src'] }` स्टैटिक विश्लेषण) पास करें।

## पैकेज

| पैकेज | भूमिका | npm | दस्तावेज़ |
| --- | --- | --- | --- |
| `@0disoft/saylo-core` | पार्सर, स्कीमा वैलिडेटर, ईगर/लेज़ी स्टोर, SSR बूट कोडेक | [npm](https://www.npmjs.com/package/@0disoft/saylo-core) | [README](packages/core/README.md) |
| `@0disoft/saylo-react` | React 19 Provider, `useI18n`, सिलेक्टर हुक्स, `renderRichText` | [npm](https://www.npmjs.com/package/@0disoft/saylo-react) | [README](packages/react/README.md) |
| `@0disoft/saylo-svelte` | Svelte 5 स्टोर्स, कॉन्टेक्स्ट हेल्पर्स, सिलेक्टर स्टोर्स, `<RichText>` | [npm](https://www.npmjs.com/package/@0disoft/saylo-svelte) | [README](packages/svelte/README.md) |
| `@0disoft/saylo-vue` | Vue 3 प्लगइन, `provideI18n`/`useI18n`, सिलेक्टर्स, `renderRichText` | [npm](https://www.npmjs.com/package/@0disoft/saylo-vue) | [README](packages/vue/README.md) |
| `@0disoft/saylo-typegen` | `AppSchema` जनरेटर और `saylo` कैटलॉग/अनुवाद CLI | [npm](https://www.npmjs.com/package/@0disoft/saylo-typegen) | [README](packages/typegen/README.md) |
| `@0disoft/saylo-vite` | Vite 8 प्लगइन, HMR लाइव ब्रिज, चयनात्मक बिल्ड, SSR हेल्पर्स | [npm](https://www.npmjs.com/package/@0disoft/saylo-vite) | [README](packages/vite/README.md) |

## दस्तावेज़

### शुरुआत करें

- [Vanilla JS / TS](docs/getting-started.md) · [केवल npm उदाहरण](examples/npm/README.md)
- [React 19](docs/getting-started-react.md) · [Svelte 5](docs/getting-started-svelte.md) · [Vue 3](docs/getting-started-vue.md)
- [SvelteKit SSR](docs/getting-started-sveltekit.md) · [स्टैटिक Astro और SvelteKit](docs/static-sites.md) · [Nuxt 4 SSR पायलट](examples/nuxt/README.md)

### वर्कफ़्लो और सुविधाएँ

- **अपग्रेड करना**: [0.x से 1.x माइग्रेशन](docs/migration-1.0.md) · [i18next माइग्रेशन](docs/migration.md) · [डायरेक्टरी माइग्रेशन](docs/migration-directory.md)
- **अनुवाद संचालन**: [PO एक्सचेंज](docs/translation-po.md) · [XLIFF 2.0 एक्सचेंज](docs/translation-xliff.md) · [बदलाव-आधारित समीक्षा](docs/translation-review-report.md) · [लोकल रिव्यू UI](docs/local-review.md) · [समीक्षक मेटाडेटा](docs/translation-metadata.md)
- **रनटाइम और बिल्ड**: [फ़ॉलबैक चेन](docs/fallback-chains.md) · [स्ट्रिक्ट रिच टेक्स्ट टाइप्स](docs/rich-text-types.md) · [स्यूडो-लोकलाइज़ेशन](docs/pseudo-localization.md) · [प्रोडक्शन कॉम्पैक्शन](docs/production-catalogs.md) · [HTTP कैटलॉग रिलीज़](docs/http-catalog-releases.md) · [कैश बजट](docs/cache-budgets.md)

### आर्किटेक्चर और रिलीज़

- [दस्तावेज़ सूचकांक](docs/README.md) — पूर्ण विनिर्देश, निर्णय लॉग और बेंचमार्क
- [उत्पाद और दायरा](docs/01-product-and-scope.md) · [आर्किटेक्चर](docs/02-architecture.md) · [अपडेट प्रोटोकॉल](docs/08-update-protocol.md)
- [नवीनतम रिलीज़ नोट्स (1.34.0)](releases/1.34.0.md) · [रिलीज़ प्रक्रिया](docs/09-release.md)

## लोकल डेवलपमेंट

Node.js 24.x आवश्यक है।

```sh
npm install
npm run check      # वर्कस्पेस बिल्ड करें, टेस्ट चलाएँ, कंज्यूमर टाइप्स जाँचें
npm run dev        # Vanilla लाइव-एडिट डेमो चलाएँ
npm run dev:react  # React लाइव-एडिट डेमो चलाएँ
npm run dev:svelte # Svelte लाइव-एडिट डेमो चलाएँ
npm run dev:vue    # Vue लाइव-एडिट डेमो चलाएँ
```

## सहायता, सुरक्षा और लाइसेंस

- प्रश्न, बग और फ़ीचर अनुरोध: [SUPPORT.md](SUPPORT.md)
- सुरक्षा कमजोरियाँ: [SECURITY.md](SECURITY.md)
- लाइसेंस: [Apache-2.0](LICENSE)
