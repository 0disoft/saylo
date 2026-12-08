<script lang="ts">
  import { getDemoView, projectAboutMessages } from '#lib/demo-messages.ts';
  import { getI18n } from '#lib/i18n.ts';
  const view = getDemoView();
  const i18n = getI18n();
  const text = $derived(projectAboutMessages($i18n, view.current.locale, !view.current.hasUsableMessages));
</script>

<section class="intro">
  <p class="eyebrow" lang="en">SHARED LAYOUT</p>
  {#if text}
    <h1>{text.heading}</h1>
    <p>{text.body}</p>
  {/if}
</section>
