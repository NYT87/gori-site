// Builds the public site (homepage, pricing, docs) into static HTML for GitHub Pages.
// Usage: npm run build [-- <outDir>]   (default: <repo>/_site)
import { mkdir, readFile, writeFile, copyFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ICON, PUBLIC_DOCS, REPO, docPage, escapeHtml, htmlName, layout, pricingCards } from './render.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');

const FAVICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#020617"/><circle cx="16" cy="16" r="9.5" fill="none" stroke="#F8FAFC" stroke-width="3" stroke-linecap="round" stroke-dasharray="44 60" transform="rotate(-20 16 16)"/><circle cx="16" cy="16" r="9.5" fill="none" stroke="#22C55E" stroke-width="3" stroke-linecap="round" stroke-dasharray="5.5 60" transform="rotate(-64 16 16)"/></svg>
`;

const FONTS = [['ibm-plex-sans', [400, 500, 600]], ['ibm-plex-sans-kr', [400, 500, 600]], ['jetbrains-mono', [400, 500]]];

function fill(template, root) {
  return template
    .replaceAll('{{pricing_cards}}', pricingCards(root))
    .replaceAll('{{root}}', root)
    .replaceAll('{{repo}}', REPO)
    .replace(/\{\{icon\.(\w+)\}\}/g, (_, name) => {
      if (!ICON[name]) throw new Error(`Unknown icon placeholder: ${name}`);
      return ICON[name];
    });
}

export async function build(outDir = join(repoRoot, '_site')) {
  await rm(outDir, { recursive: true, force: true });
  await mkdir(join(outDir, 'docs'), { recursive: true });
  await mkdir(join(outDir, 'assets'), { recursive: true });
  const written = [];
  const write = async (path, html) => {
    // Keep the complete preview, but never send visitors to the private platform repository.
    const published = html
      .replace(/<a\b([^>]*?)href="https:\/\/github\.com\/NYT87\/gori(?:[/#?][^"]*)?"([^>]*)>([\s\S]*?)<\/a>/gi,
        '<span class="ds-badge"><span class="ds-badge__dot"></span><span data-i18n="launch.status">Coming soon</span></span>')
      .replaceAll(REPO + '.git', '&lt;repository-url-at-launch&gt;')
      .replaceAll(REPO, 'Repository available at public launch');
    await writeFile(join(outDir, path), published);
    written.push(path);
  };

  // Top-level pages
  const pages = [
    { src: 'index.html', out: 'index.html', page: 'home', title: 'Gori',
      description: 'The open-source tool layer for AI agents: Naver, Kakao, and other Korean services as typed tools over MCP or HTTP. Self-host on Docker or Cloudflare Workers.' },
    { src: 'agents.html', out: 'agents.html', page: 'agents', title: 'Gori for agents',
      description: 'Connect AI agents to Naver, Kakao, and other Korean services: typed tools over MCP or HTTP tool calling.' },
    { src: 'pricing.html', out: 'pricing.html', page: 'pricing', title: 'Pricing',
      description: 'Gori is free to self-host under AGPL-3.0. Gori Cloud is coming soon; support is available for teams.' },
    { src: 'privacy.html', out: 'privacy.html', page: 'privacy', title: 'Privacy',
      description: 'What the Gori website collects: nothing. No cookies, analytics, or trackers.' },
    { src: 'terms.html', out: 'terms.html', page: 'terms', title: 'Terms',
      description: 'Terms of service for Gori Cloud and the Gori website, taking effect when Gori Cloud opens.' },
    { src: 'refunds.html', out: 'refunds.html', page: 'refunds', title: 'Refunds',
      description: 'How refunds work for Gori Cloud subscriptions, taking effect when Gori Cloud opens.' },
    { src: 'cloud-privacy.html', out: 'cloud-privacy.html', page: 'cloud-privacy', title: 'Cloud privacy',
      description: 'How Gori Cloud handles personal data, taking effect when Gori Cloud opens.' },
  ];
  for (const p of pages) {
    const body = fill(await readFile(join(here, 'pages', p.src), 'utf8'), '');
    await write(p.out, layout({ ...p, root: '', body, path: p.out === 'index.html' ? '' : p.out }));
  }

  // Docs
  const docs = [];
  for (const d of PUBLIC_DOCS) {
    const markdown = await readFile(join(repoRoot, 'docs', d.file), 'utf8');
    const title = markdown.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? d.file;
    docs.push({ ...d, title, markdown });
  }
  for (const d of docs) {
    const { title, body } = docPage({ file: d.file, markdown: d.markdown, docs });
    const path = `docs/${htmlName(d.file)}`;
    await write(path, layout({ title, description: d.summary, root: '../', page: 'docs', body, path }));
  }
  const cards = docs.map(d => `<a class="doc-card ds-card" href="${htmlName(d.file)}"><strong>${escapeHtml(d.title)}</strong><span>${escapeHtml(d.summary)}</span></a>`).join('\n');
  const indexBody = `<section class="page-hero" aria-labelledby="docs-h">
  <div class="ds-container">
    <div class="eyebrow" data-i18n="docs.eyebrow">Documentation</div>
    <h1 id="docs-h" data-i18n="docs.title">Gori documentation</h1>
    <p class="lede" data-i18n="docs.lede">Connecting agents, the API reference, configuration, operations, and the development guide.</p>
  </div>
</section>
<section aria-label="Documents">
  <div class="ds-container" style="display:grid;gap:32px">
    <div class="doc-cards">${cards}</div>
    <div class="head" style="margin:0">
      <h2 class="ds-section__title" style="font-size:22px" data-i18n="docs.start">New here?</h2>
      <p class="lede" data-i18n="docs.start.body">Start with local development in the README, then connect your agent with the agent guide.</p>
      <a class="more-link" style="margin-top:0" href="${REPO}#local-development"><span data-i18n="docs.readme">Read the README on GitHub</span>${ICON.arrow}</a>
    </div>
  </div>
</section>`;
  await write('docs/index.html', layout({ title: 'Documentation', description: 'Gori documentation: API, configuration, operations, and development.', root: '../', page: 'docs', body: indexBody, path: 'docs/' }));

  // 404 (GitHub Pages serves it for unknown paths; absolute links because the depth is unknown)
  const notFound = `<section class="page-hero"><div class="ds-container">
  <div class="eyebrow">404</div>
  <h1>This page isn't here.</h1>
  <p class="lede">The link may be old, or the page moved. Try the homepage or the documentation.</p>
  <div class="ctas"><a class="ds-btn ds-btn--primary ds-btn--lg" href="/gori-site/">Gori home</a><a class="ds-btn ds-btn--secondary ds-btn--lg" href="/gori-site/docs/">Documentation</a></div>
</div></section>`;
  await write('404.html', layout({ title: 'Not found', description: 'Page not found.', root: '/gori-site/', page: '404', body: notFound, path: '404.html' }));

  // Assets
  // Design system: shared tokens, component styles and the menu behaviour (0.45 KB), plus the shared Gori theme.
  const resolveAsset = spec => fileURLToPath(import.meta.resolve(spec));
  await copyFile(resolveAsset('@nyt87/tokens/tokens.css'), join(outDir, 'assets/tokens.css'));
  await copyFile(resolveAsset('@nyt87/ui/styles.css'), join(outDir, 'assets/ds.css'));
  await copyFile(resolveAsset('@nyt87/ui/menu'), join(outDir, 'assets/menu.js'));
  // The Gori theme is a shared preset in the design system (its build checks WCAG contrast), shipped as is.
  await copyFile(resolveAsset('@nyt87/tokens/themes/gori.css'), join(outDir, 'assets/gori-theme.css'));
  // Fonts are self-hosted, so pages make no request to Google. Only woff2 ships; the unicode ranges mean a page
  // downloads just the subsets it uses. The fonts are OFL and the icons ISC/MIT: their licences ship with them.
  await mkdir(join(outDir, 'assets/fonts'), { recursive: true });
  await mkdir(join(outDir, 'assets/licenses'), { recursive: true });
  let fontCss = '';
  for (const [name, weights] of FONTS) {
    for (const weight of weights) {
      const cssPath = resolveAsset(`@fontsource/${name}/${weight}.css`);
      const css = (await readFile(cssPath, 'utf8')).replace(/, url\(\.\/files\/[^)]+\.woff\) format\('woff'\)/g, '');
      for (const [, file] of css.matchAll(/url\(\.\/files\/([^)]+)\)/g)) await copyFile(join(dirname(cssPath), 'files', file), join(outDir, 'assets/fonts', file));
      fontCss += css.replaceAll('./files/', 'fonts/');
    }
    await copyFile(resolveAsset(`@fontsource/${name}/LICENSE`), join(outDir, `assets/licenses/${name}.txt`));
  }
  await writeFile(join(outDir, 'assets/fonts.css'), fontCss);
  await copyFile(join(dirname(resolveAsset('@nyt87/icons')), '../THIRD-PARTY-NOTICES.md'), join(outDir, 'assets/licenses/icons-third-party.md'));
  await copyFile(join(dirname(resolveAsset('@nyt87/icons')), '../LICENSE'), join(outDir, 'assets/licenses/nyt87-design-system.txt'));
  await copyFile(join(here, 'site.css'), join(outDir, 'assets/site.css'));
  await copyFile(join(here, 'client.js'), join(outDir, 'assets/client.js'));
  await copyFile(join(repoRoot, 'docs/assets/banners/og-image.png'), join(outDir, 'assets/og-image.png'));
  await writeFile(join(outDir, 'assets/favicon.svg'), FAVICON);
  await writeFile(join(outDir, '.nojekyll'), '');
  return { outDir, pages: written };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const out = process.argv[2] ? resolve(process.argv[2]) : undefined;
  const { outDir, pages } = await build(out);
  console.log(`Built ${pages.length} pages into ${outDir}`);
}
