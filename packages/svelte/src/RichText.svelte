<script lang="ts">
  import RichText from './RichText.svelte';
  import { keyedRichTextParts } from './rich-text.js';
  import type { RichTextProps } from './rich-text.js';

  let { parts, renderers = {} }: RichTextProps = $props();
  const entries = $derived(keyedRichTextParts(parts).map(({ key, part }) => ({
    key, part,
    renderer: part.type === 'tag' && Object.hasOwn(renderers, part.name) ? renderers[part.name] : undefined,
  })));
</script>

{#each entries as { key, part, renderer } (key)}
  {#if part.type === 'text'}
    {part.value}
  {:else}
    {#snippet children()}<RichText parts={part.children} {renderers} />{/snippet}
    {#if typeof renderer === 'function'}
      {@render renderer(children)}
    {:else}
      {@render children()}
    {/if}
  {/if}
{/each}
