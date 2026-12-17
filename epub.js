/*
 * epub.js — converts an AO3 "Download > HTML" file into an AO3/Calibre-style EPUB 2.
 *
 * Structure and metadata mirror AO3's native EPUBs (Calibre output):
 *   split_000 preface, split_001 title/summary/notes, one file per chapter,
 *   afterword, flat dc:subject tag list, calibre series meta, toc.ncx.
 * Based on the logic of the community ao3_epub.py script (credit: thanks to Daly for the mod that inspired this).
 *
 * Needs DOMParser (background page), TextEncoder, Blob.
 * Compresses with CompressionStream when available, otherwise stores.
 */
(function (root) {
  'use strict';

  const XHTML_NS = 'http://www.w3.org/1999/xhtml';

  const VALID_TAGS = new Set([
    'a','abbr','b','blockquote','br','cite','code','dd','del','div','dl','dt','em',
    'h1','h2','h3','h4','h5','h6','hr','i','li','ol','p','pre','q','s','small',
    'span','strong','sub','sup','table','tbody','td','th','thead','tr','u','ul'
  ]);
  const DROP_TAGS = new Set([
    'script','style','iframe','object','embed','svg','video','audio','noscript',
    'template','img','canvas','link','meta','head','title'
  ]);
  const VOID = new Set(['br', 'hr']);
  const ATTRS = new Set([
    'class','id','title','href','alt','colspan','rowspan','lang','dir','style','rel'
  ]);
  const SKIP_SUBJECT_FIELDS = new Set(['language', 'stats', 'collections', 'series']);

  const LANGS = {
    english:'en', deutsch:'de', 'français':'fr', 'español':'es', italiano:'it',
    'português brasileiro':'pt-BR', 'português europeu':'pt-PT', 'русский':'ru',
    '日本語':'ja', '한국어':'ko', polski:'pl', nederlands:'nl', svenska:'sv',
    suomi:'fi', dansk:'da', norsk:'no', 'türkçe':'tr', 'čeština':'cs', magyar:'hu',
    'українська':'uk', 'العربية':'ar', 'עברית':'he', 'ελληνικά':'el'
  };

  // ── text helpers ──
  const clean = s => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '');
  const escText = s => clean(String(s)).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const escAttr = s => escText(s).replace(/"/g, '&quot;');
  const txt = n => (n ? n.textContent.replace(/\s+/g, ' ').trim() : '');

  function langCode(name) {
    const n = (name || '').trim();
    if (LANGS[n.toLowerCase()]) return LANGS[n.toLowerCase()];
    if (/^[a-z]{2,3}(-[a-z0-9]+)*$/i.test(n)) return n;
    return 'en';
  }

  function uuid4() {
    if (root.crypto && root.crypto.randomUUID) return root.crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
      const r = Math.random() * 16 | 0;
      return (c === 'x' ? r : (r & 3 | 8)).toString(16);
    });
  }

  // ── sanitizer: HTML DOM -> strict XHTML string ──
  function attrsOf(el) {
    let out = '';
    for (const a of el.attributes) {
      const k = a.name.toLowerCase();
      if (!ATTRS.has(k)) continue;
      if (k === 'href' && (/^\s*javascript:/i.test(a.value) || a.value.startsWith('#'))) continue;
      out += ` ${k}="${escAttr(a.value)}"`;
    }
    return out;
  }
  const openTag = el => `<${el.localName}${attrsOf(el)}>`;

  function ser(node) {
    if (node.nodeType === 3) return escText(node.nodeValue);
    if (node.nodeType !== 1) return '';
    const tag = node.localName.toLowerCase();
    if (DROP_TAGS.has(tag)) return '';
    if (!VALID_TAGS.has(tag)) return serKids(node);   // unwrap unknown tags, keep content
    if (VOID.has(tag)) return `<${tag}${attrsOf(node)}/>`;
    return `<${tag}${attrsOf(node)}>${serKids(node)}</${tag}>`;
  }
  const serKids = el => Array.from(el.childNodes, ser).join('');
  const serList = nodes => nodes.map(ser).join('\n');

  // ── parse the AO3 HTML ──
  function parseAo3(htmlText) {
    const doc = new DOMParser().parseFromString(htmlText.replace(/^\uFEFF/, ''), 'text/html');
    const preface = doc.getElementById('preface');
    const chapters = doc.getElementById('chapters');
    if (!preface || !chapters) {
      throw new Error('Not an AO3 HTML download (preface or chapters missing)');
    }
    const afterword = doc.getElementById('afterword');

    const title = txt(preface.querySelector('h1')) || txt(doc.querySelector('title')) || 'Untitled';
    let authors = Array.from(preface.querySelectorAll('.byline a'), txt).filter(Boolean);
    if (!authors.length) {
      authors = [txt(preface.querySelector('.byline')).replace(/^by\s+/i, '') || 'Anonymous'];
    }

    // tag fields: dt -> dd element
    const fields = {};
    const dl = preface.querySelector('dl.tags');
    if (dl) {
      for (const dt of dl.querySelectorAll('dt')) {
        const dd = dt.nextElementSibling;
        if (dd && dd.localName === 'dd') fields[txt(dt).replace(/:$/, '').toLowerCase()] = dd;
      }
    }
    const tagNames = dd => {
      const links = Array.from(dd.querySelectorAll('a'), txt).filter(Boolean);
      const names = links.length ? links : [txt(dd)];
      return names.map(n => n === 'Creator Chose Not To Use Archive Warnings'
        ? 'Choose Not To Use Archive Warnings' : n);
    };
    const subjects = ['Fanworks'];
    for (const [key, dd] of Object.entries(fields)) {
      if (SKIP_SUBJECT_FIELDS.has(key)) continue;
      for (const t of tagNames(dd)) if (t && !subjects.includes(t)) subjects.push(t);
    }

    // series: "Part 2 of <a>Name</a>"
    let series = null;
    if (fields.series) {
      const name = txt(fields.series.querySelector('a'));
      const m = txt(fields.series).match(/Part\s+(\d+)/i);
      if (name) series = { name, index: m ? m[1] : '1' };
    }

    // summary: <p>Summary</p><blockquote class="userstuff">
    let summaryHtml = '';
    for (const p of preface.querySelectorAll('p')) {
      if (txt(p) === 'Summary' && p.nextElementSibling && p.nextElementSibling.localName === 'blockquote') {
        summaryHtml = serKids(p.nextElementSibling).trim();
        break;
      }
    }

    const published = (fields.stats ? txt(fields.stats) : '').match(/Published:\s*(\d{4}-\d{2}-\d{2})/);

    // chapter grouping: a "meta group" div with a heading starts a new chapter
    const kids = Array.from(chapters.children);
    const groups = [];
    let cur = [];
    for (const el of kids) {
      const starts = el.classList.contains('meta') && el.classList.contains('group') &&
        el.querySelector('h2.heading, h3.heading');
      if (starts && cur.length) { groups.push(cur); cur = []; }
      cur.push(el);
    }
    if (cur.length) groups.push(cur);

    return {
      title, authors, subjects, series, summaryHtml,
      language: langCode(fields.language ? txt(fields.language) : 'English'),
      date: published ? published[1] : new Date().toISOString().slice(0, 10),
      pageTitle: txt(doc.querySelector('title')) || title,
      css: Array.from(doc.querySelectorAll('style'), s => s.textContent).join('\n'),
      preface, chapters, groups, afterword
    };
  }

  // ── build the book's xhtml files ──
  function buildDocs(book, base) {
    const docs = [];   // { label|null, body }

    // preface split at <h1>: part A = message + tag box, part B = title/byline/summary/notes
    const a = [], b = [];
    let seenH1 = false;
    for (const el of Array.from(book.preface.children)) {
      if (!seenH1 && el.classList.contains('meta')) {
        const inA = [], inB = [];
        for (const c of Array.from(el.childNodes)) {
          if (!seenH1 && c.nodeType === 1 && c.localName === 'h1') seenH1 = true;
          (seenH1 ? inB : inA).push(c);
        }
        a.push(`${openTag(el)}${serList(inA)}</div>`);
        if (inB.length) b.push(`${openTag(el)}${serList(inB)}</div>`);
      } else {
        (seenH1 ? b : a).push(ser(el));
      }
    }
    const wrapPreface = parts => `${openTag(book.preface)}\n${parts.join('\n')}\n</div>`;
    docs.push({ label: 'Preface', body: wrapPreface(a) });
    if (b.length) docs.push({ label: null, body: wrapPreface(b) });

    // chapters
    const wrapChapters = inner => `${openTag(book.chapters)}\n${inner}\n</div>`;
    if (book.groups.length > 1) {
      for (const g of book.groups) {
        const label = txt(g[0].querySelector('h2, h3')) || `Chapter ${docs.length - 1}`;
        docs.push({ label, body: wrapChapters(serList(g)) });
      }
    } else {
      const only = book.groups[0] || [];
      const label = txt(only[0] && only[0].querySelector('h2.heading, h3.heading')) || book.title;
      docs.push({ label, body: wrapChapters(serList(only)) });
    }

    if (book.afterword) docs.push({ label: 'Afterword', body: ser(book.afterword) });

    docs.forEach((d, i) => { d.file = `${base}_split_${String(i).padStart(3, '0')}.xhtml`; });
    return docs;
  }

  const page = (title, lang, body) =>
`<?xml version='1.0' encoding='utf-8'?>
<html xmlns="${XHTML_NS}" lang="${lang}" xml:lang="${lang}">
  <head>
    <title>${escText(title)}</title>
    <meta http-equiv="Content-Type" content="text/html; charset=utf-8"/>
    <link rel="stylesheet" type="text/css" href="stylesheet.css"/>
  </head>
  <body>
${body}
</body></html>
`;

  function buildOpf(book, docs, id) {
    const subj = book.subjects.map(s => `    <dc:subject>${escText(s)}</dc:subject>`).join('\n');
    const creators = book.authors.map(n =>
      `    <dc:creator opf:file-as="${escAttr(n)}" opf:role="aut">${escText(n)}</dc:creator>`).join('\n');
    const series = book.series
      ? `    <meta name="calibre:series" content="${escAttr(book.series.name)}"/>\n` +
        `    <meta name="calibre:series_index" content="${escAttr(book.series.index)}"/>\n`
      : '';
    const desc = book.summaryHtml ? `    <dc:description>${escText(book.summaryHtml)}</dc:description>\n` : '';
    const items = docs.map((d, i) =>
      `    <item id="html${i + 1}" href="${d.file}" media-type="application/xhtml+xml"/>`).join('\n');
    const spine = docs.map((_, i) => `    <itemref idref="html${i + 1}"/>`).join('\n');
    return `<?xml version='1.0' encoding='utf-8'?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="uuid_id">
  <metadata xmlns:opf="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:calibre="http://calibre.kovidgoyal.net/2009/metadata">
    <dc:title>${escText(book.title)}</dc:title>
    <meta name="calibre:timestamp" content="${new Date().toISOString().replace('Z', '+00:00')}"/>
    <dc:language>${escText(book.language)}</dc:language>
${creators}
    <dc:identifier id="uuid_id" opf:scheme="uuid">${id}</dc:identifier>
    <meta name="calibre:title_sort" content="${escAttr(book.title.toLowerCase())}"/>
${desc}    <dc:publisher>Archive of Our Own</dc:publisher>
${series}${subj}
    <dc:date>${book.date}T00:00:00+00:00</dc:date>
  </metadata>
  <manifest>
${items}
    <item id="css" href="stylesheet.css" media-type="text/css"/>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
  </manifest>
  <spine toc="ncx">
${spine}
  </spine>
</package>
`;
  }

  function buildNcx(book, docs, id) {
    const points = docs.filter(d => d.label).map((d, i) =>
`    <navPoint id="num_${i + 1}" playOrder="${i + 1}">
      <navLabel><text>${escText(d.label)}</text></navLabel>
      <content src="${d.file}"/>
    </navPoint>`).join('\n');
    return `<?xml version='1.0' encoding='utf-8'?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1" xml:lang="${escAttr(book.language)}">
  <head>
    <meta name="dtb:uid" content="${id}"/>
    <meta name="dtb:depth" content="1"/>
    <meta name="dtb:generator" content="Send to AvesO3"/>
    <meta name="dtb:totalPageCount" content="0"/>
    <meta name="dtb:maxPageNumber" content="0"/>
  </head>
  <docTitle><text>${escText(book.title)}</text></docTitle>
  <navMap>
${points}
  </navMap>
</ncx>
`;
  }

  // ── well-formedness check (fail loudly instead of sending a bad file) ──
  function assertWellFormed(name, xml, mime) {
    let doc;
    try { doc = new DOMParser().parseFromString(xml, mime); }
    catch (e) { throw new Error(`${name} is not well-formed: ${e.message}`); }
    if (doc.getElementsByTagName('parsererror').length) {
      throw new Error(`${name} is not well-formed XML`);
    }
  }

  // ── minimal zip writer ──
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[n] = c >>> 0;
    }
    return t;
  })();
  function crc32(buf) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }
  async function deflateRaw(data) {
    const stream = new Blob([data]).stream().pipeThrough(new CompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  async function buildZip(entries) {
    const enc = new TextEncoder();
    const canDeflate = typeof CompressionStream !== 'undefined';
    const DOS_DATE = 0x21;   // 1980-01-01, fixed
    const chunks = [], central = [];
    let offset = 0, cdSize = 0;

    for (const e of entries) {
      const name = enc.encode(e.name);
      const crc = crc32(e.data);
      let body = e.data, method = 0;
      if (!e.store && canDeflate && e.data.length > 64) {
        const d = await deflateRaw(e.data);
        if (d.length < e.data.length) { body = d; method = 8; }
      }
      const lh = new DataView(new ArrayBuffer(30));
      lh.setUint32(0, 0x04034b50, true);  lh.setUint16(4, 20, true);
      lh.setUint16(6, 0x0800, true);      lh.setUint16(8, method, true);
      lh.setUint16(10, 0, true);          lh.setUint16(12, DOS_DATE, true);
      lh.setUint32(14, crc, true);        lh.setUint32(18, body.length, true);
      lh.setUint32(22, e.data.length, true);
      lh.setUint16(26, name.length, true); lh.setUint16(28, 0, true);
      chunks.push(new Uint8Array(lh.buffer), name, body);

      const ch = new DataView(new ArrayBuffer(46));
      ch.setUint32(0, 0x02014b50, true);  ch.setUint16(4, 20, true);
      ch.setUint16(6, 20, true);          ch.setUint16(8, 0x0800, true);
      ch.setUint16(10, method, true);     ch.setUint16(12, 0, true);
      ch.setUint16(14, DOS_DATE, true);   ch.setUint32(16, crc, true);
      ch.setUint32(20, body.length, true); ch.setUint32(24, e.data.length, true);
      ch.setUint16(28, name.length, true); ch.setUint32(42, offset, true);
      central.push(new Uint8Array(ch.buffer), name);

      offset += 30 + name.length + body.length;
      cdSize += 46 + name.length;
    }
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, entries.length, true); end.setUint16(10, entries.length, true);
    end.setUint32(12, cdSize, true);        end.setUint32(16, offset, true);
    return new Blob([...chunks, ...central, new Uint8Array(end.buffer)], { type: 'application/epub+zip' });
  }

  // ── public entry point ──
  async function convert(htmlText) {
    const book = parseAo3(htmlText);
    const base = book.title.replace(/[^a-zA-Z0-9 _-]/g, '').replace(/ /g, '_').trim() || 'work';
    const docs = buildDocs(book, base);
    const id = uuid4();

    const pages = docs.map(d => ({ file: d.file, xml: page(book.pageTitle, book.language, d.body) }));
    const opf = buildOpf(book, docs, id);
    const ncx = buildNcx(book, docs, id);
    const container =
`<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>
`;

    for (const p of pages) assertWellFormed(p.file, p.xml, 'application/xhtml+xml');
    assertWellFormed('content.opf', opf, 'application/xml');
    assertWellFormed('toc.ncx', ncx, 'application/xml');

    const enc = new TextEncoder();
    const entries = [
      { name: 'mimetype', data: enc.encode('application/epub+zip'), store: true },
      { name: 'META-INF/container.xml', data: enc.encode(container) },
      { name: 'content.opf', data: enc.encode(opf) },
      { name: 'toc.ncx', data: enc.encode(ncx) },
      { name: 'stylesheet.css', data: enc.encode(clean(book.css)) },
      ...pages.map(p => ({ name: p.file, data: enc.encode(p.xml) }))
    ];
    const blob = await buildZip(entries);
    return { blob, filename: base + '.epub', title: book.title, sections: docs.length };
  }

  const api = { convert };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Ao3Epub = api;
})(typeof self !== 'undefined' ? self : globalThis);