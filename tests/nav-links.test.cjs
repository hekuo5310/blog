const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const { build } = require('esbuild');
const vm = require('node:vm');
let html;
before(async () => {
  const bundle = await build({ entryPoints: ['src/html.ts'], bundle: true, platform: 'node', format: 'cjs', write: false, loader: { '.txt': 'text' } });
  const module = { exports: {} };
  vm.runInNewContext(bundle.outputFiles[0].text, { module, exports: module.exports, require });
  html = module.exports;
});
const cfg = navLinks => ({ title: 'Blog', desc: '', navLinks });
const plain = value => JSON.parse(JSON.stringify(value));

test('custom top bar accepts text, icon-only and icon-plus-text links', () => {
  const links = html.parseNavLinks([
    '[归档](/archive)',
    '[![待办](/favicon.ico)](/todos)',
    '[![待办图标](https://example.com/todo.png) 待办](/todos)',
    '[关于 ![关于图标](/icons/about.svg)](/p/about)',
    '  [外站](https://example.com)  ',
    'not a link',
    ''
  ].join('\n'));
  assert.deepEqual(plain(links), [
    { label: '归档', url: '/archive' },
    { label: '', url: '/todos', icon: '/favicon.ico', iconAlt: '待办' },
    { label: '待办', url: '/todos', icon: 'https://example.com/todo.png', iconAlt: '待办图标' },
    { label: '关于', url: '/p/about', icon: '/icons/about.svg', iconAlt: '关于图标' },
    { label: '外站', url: 'https://example.com' }
  ]);
  // 空 alt + 带方括号的文字：序列化后再次解析不能丢链接
  const bracket = html.parseNavLinks('[![](/favicon.ico) [文档]](/archive)');
  assert.deepEqual(plain(html.parseNavLinks(html.formatNavLinks(bracket))), plain(bracket));
  // 图标地址里未配平的方括号不能误认外层标签结束符
  const bracketIcon = html.parseNavLinks([
    '[![待办](https://example.com/icon.svg?variant=])](/todos)',
    '[![待办](https://example.com/icon.svg?variant=[) 待办](/todos)'
  ].join('\n'));
  assert.deepEqual(plain(bracketIcon), [
    { label: '', url: '/todos', icon: 'https://example.com/icon.svg?variant=]', iconAlt: '待办' },
    { label: '待办', url: '/todos', icon: 'https://example.com/icon.svg?variant=[', iconAlt: '待办' }
  ]);
  assert.deepEqual(plain(html.parseNavLinks(html.formatNavLinks(bracketIcon))), plain(bracketIcon));
  // Round-trip through the settings textarea format.
  assert.deepEqual(plain(html.parseNavLinks(html.formatNavLinks(links))), plain(links));
});

test('unsafe link and icon protocols are rejected at parse and render time', () => {
  assert.deepEqual(plain(html.parseNavLinks([
    '[x](javascript:alert(1))',
    '[x](data:text/html;base64,PHNjcmlwdD4=)',
    '[![x](javascript:alert(1))](/todos)',
    '[![x](data:image/svg+xml;base64,PHN2Zz4=)](/todos)',
    '[x](//evil.example/phish)'
  ].join('\n'))), []);
  const rendered = html.layout('t', '<main>x</main>', false, undefined,
    cfg([{ label: 'x', url: 'javascript:alert(1)' }, { label: '', url: '/todos', icon: 'data:image/svg+xml,<svg onload=alert(1)>' }]));
  assert.doesNotMatch(rendered, /javascript:|onload/);
  assert.match(rendered, /href="\/todos"/);
});

test('/todos is reachable from the top bar, with or without a custom link', () => {
  const builtin = html.layout('t', '<main>x</main>', false, undefined, cfg([]));
  assert.match(builtin, /<a class="nav-report" href="\/todos">待办<\/a>/);

  const iconOnly = html.layout('t', '<main>x</main>', false, undefined,
    cfg(html.parseNavLinks('[![待办](/favicon.ico)](/todos)')));
  assert.match(iconOnly, /<a class="nav-custom-link" href="\/todos" title="待办" aria-label="待办"><img class="nav-link-icon" src="\/favicon\.ico" alt="待办"/);
  assert.doesNotMatch(iconOnly, /class="nav-report" href="\/todos"/);
  assert.equal((iconOnly.match(/href="\/todos"/g) || []).length, 1);

  const iconText = html.layout('t', '<main>x</main>', false, undefined,
    cfg(html.parseNavLinks('[![待办图标](/favicon.ico) 待办](/todos/)')));
  assert.match(iconText, /<img class="nav-link-icon" src="\/favicon\.ico" alt=""[^>]*><span>待办<\/span>/);
  assert.doesNotMatch(iconText, /class="nav-report" href="\/todos"/);

  // /todos// 不可达、绝对地址无法确认本站，均不去重，保留内置入口
  const doubleSlash = html.layout('t', '<main>x</main>', false, undefined,
    cfg(html.parseNavLinks('[待办](/todos//)')));
  assert.match(doubleSlash, /class="nav-report" href="\/todos"/);
  const absolute = html.layout('t', '<main>x</main>', false, undefined,
    cfg(html.parseNavLinks('[待办](https://blog.example.com/todos)')));
  assert.match(absolute, /class="nav-report" href="\/todos"/);

  const admin = html.layout('t', '<main>x</main>', true, undefined,
    cfg(html.parseNavLinks('[![待办](/favicon.ico)](/todos)')));
  assert.match(admin, /class="nav-custom-link" href="\/todos"/);
  assert.equal((admin.match(/href="\/todos"/g) || []).length, 1);
});

test('settings page documents icon links and the /todos example', () => {
  const page = html.settingsPage(cfg(html.parseNavLinks('[![待办](/favicon.ico) 待办](/todos)')));
  assert.match(page, /自定义顶栏/);
  assert.match(page, /图标可单独使用或与文字组合/);
  assert.match(page, /\[\!\[待办\]\(https:\/\/weavatar\.com\/avatar\/[a-f0-9]+\) 待办\]\(\/todos\)/);
});

test('legacy plain labels with unmatched brackets survive a settings round-trip', () => {
  const links = html.parseNavLinks('[a[b](/archive)');
  assert.equal(JSON.stringify(links), JSON.stringify([{ label: 'a[b', url: '/archive' }]));
  assert.equal(JSON.stringify(html.parseNavLinks(html.formatNavLinks(links))), JSON.stringify(links));
});

test('legacy plain labels containing ![ survive a settings round-trip', () => {
  const links = html.parseNavLinks('[a![b](/archive)');
  assert.equal(JSON.stringify(links), JSON.stringify([{ label: 'a![b', url: '/archive' }]));
  assert.equal(JSON.stringify(html.parseNavLinks(html.formatNavLinks(links))), JSON.stringify(links));
});
