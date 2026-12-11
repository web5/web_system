import { describe, expect, it } from 'vitest';
import { escapeHtml, renderMarkdown } from './markdownRender';

describe('块级渲染', () => {
  it('标题 h1–h4', () => {
    const html = renderMarkdown('# 一级\n## 二级\n### 三级\n#### 四级').html;
    expect(html).toContain('<h1>一级</h1>');
    expect(html).toContain('<h2>二级</h2>');
    expect(html).toContain('<h3>三级</h3>');
    expect(html).toContain('<h4>四级</h4>');
  });

  it('段落内的换行保留为 <br />（聊天里换行就是换行）', () => {
    expect(renderMarkdown('第一行\n第二行').html).toBe('<p>第一行<br />第二行</p>');
  });

  it('无序/有序列表', () => {
    expect(renderMarkdown('- 甲\n- 乙').html).toBe('<ul><li>甲</li><li>乙</li></ul>');
    expect(renderMarkdown('1. 一\n2. 二').html).toBe('<ol><li>一</li><li>二</li></ol>');
  });

  it('管道表格渲染成 table（模型常输出行情表）', () => {
    const html = renderMarkdown('| 指标 | 数值 |\n| --- | --- |\n| 现价 | 69.90 |\n| 涨跌 | -0.04 |').html;
    expect(html).toContain('<table><thead><tr><th>指标</th><th>数值</th></tr></thead>');
    expect(html).toContain('<td>现价</td><td>69.90</td>');
    expect(html).not.toContain('| --- |');
  });

  it('表格单元格里的 HTML 仍然转义', () => {
    const html = renderMarkdown('| A |\n| --- |\n| <script>x</script> |').html;
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('引用与分隔线', () => {
    const html = renderMarkdown('> 引用一行\n> 第二行\n\n---').html;
    expect(html).toContain('<blockquote>引用一行<br />第二行</blockquote>');
    expect(html).toContain('<hr />');
  });

  it('代码块：内容转义、保留语言标记、不解析行内语法', () => {
    const html = renderMarkdown('```ts\nconst a = "<b>*x*</b>";\n```').html;
    expect(html).toContain('<pre><code class="language-ts">');
    expect(html).toContain('&lt;b&gt;*x*&lt;/b&gt;');
    expect(html).not.toContain('<b>');
  });

  it('未闭合围栏容错到末尾（不吞字、不报错）', () => {
    const html = renderMarkdown('```js\n没有闭合').html;
    expect(html).toContain('<pre><code class="language-js">没有闭合</code></pre>');
  });
});

describe('行内渲染', () => {
  it('粗体 / 斜体 / 行内代码', () => {
    const html = renderMarkdown('**重点** 和 *强调* 和 `code`').html;
    expect(html).toContain('<strong>重点</strong>');
    expect(html).toContain('<em>强调</em>');
    expect(html).toContain('<code>code</code>');
  });

  it('行内代码里的星号不被当成斜体', () => {
    const html = renderMarkdown('`a*b*c`').html;
    expect(html).toBe('<p><code>a*b*c</code></p>');
  });

  it('安全链接：http/https 可点，带 noreferrer', () => {
    const html = renderMarkdown('[例子](https://example.com/a)').html;
    expect(html).toContain('href="https://example.com/a"');
    expect(html).toContain('rel="noreferrer noopener"');
    expect(html).toContain('target="_blank"');
  });

  it('危险协议降级成纯文本（不生成 href）', () => {
    for (const md of ['[x](javascript:alert(1))', '[x](data:text/html,<b>)', '[x](/etc/passwd)']) {
      const html = renderMarkdown(md).html;
      expect(html).not.toContain('href=');
      expect(html).toContain('<p>');
    }
  });
});

describe('HTML 安全（白名单）', () => {
  it('原始标签一律转义，不产生可执行节点', () => {
    const html = renderMarkdown('<img src=x onerror=alert(1)> <script>alert(2)</script>').html;
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<script');
    expect(html).toContain('&lt;img');
    expect(html).toContain('&lt;script');
  });

  it('属性里的引号被转义（不会逃逸出标签）', () => {
    expect(renderMarkdown('[a](https://x.com/?q=")').html).toContain('&quot;');
  });

  it('escapedHtml 计数反映输入里被转义的左尖括号', () => {
    expect(renderMarkdown('<b>hi</b>').escapedHtml).toBe(2);
    expect(renderMarkdown('纯文本').escapedHtml).toBe(0);
  });

  it('escapeHtml 基础映射', () => {
    expect(escapeHtml(`<>&"'`)).toBe('&lt;&gt;&amp;&quot;&#39;');
  });
});

describe('长度保护', () => {
  it('超 maxChars 截断并标记', () => {
    const rendered = renderMarkdown('a'.repeat(500), { maxChars: 200 });
    expect(rendered.truncated).toBe(true);
    expect(rendered.html.length).toBeLessThan(400);
  });

  it('未超限不标截断', () => {
    expect(renderMarkdown('短', { maxChars: 200 }).truncated).toBe(false);
  });
});
