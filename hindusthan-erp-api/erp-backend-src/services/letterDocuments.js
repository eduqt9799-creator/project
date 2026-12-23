/**
 * Pure-Node document generation for letter requests.
 *
 * The deployment has no PDF or DOCX library, and adding native/binary
 * dependencies to a Google Sheets backed ERP is not worth it. Both files are
 * therefore written by hand:
 *
 *   - DOCX is an OOXML package, which is just a ZIP of XML parts. We use the
 *     ZIP "store" method (no compression), so only the container framing and a
 *     CRC-32 are needed.
 *   - PDF is a small 1.4 document with the standard Times fonts, so no font
 *     embedding or compression is required.
 *
 * The input is always the plain-text content stored on the request row. Both
 * renderers parse the same lines and apply the reference letter's styles:
 * centred college heading, right-aligned date, bold From/To labels and subject,
 * Times New Roman body at 11pt on an A4 page with 20mm margins.
 */

// ------------------------------------------------------------------ shared

const PDF_PAGE_WIDTH = 595.28;
const PDF_PAGE_HEIGHT = 841.89;
const PDF_MARGIN = 56.7; // 1134 twips (20mm), matching the reference document.

const stripNonAscii = (text) =>
  String(text || '')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u20B9/g, 'Rs.')
    .replace(/[^\x20-\x7E\n]/g, '');

const isLetterTitle = (line) => /^(?:LEAVE|PERMISSION|ON DUTY)\s+LETTER$/i.test(String(line || '').trim());

const isBoldLine = (line, index = 0) => {
  const text = String(line || '').trim();
  if (!text) return false;
  if (index <= 1) return true; // college + department heading
  if (isLetterTitle(text)) return true;
  if (/^Subject:/i.test(text)) return true;
  if (/^Yours faithfully/i.test(text)) return true;
  if (text === 'From' || text === 'To') return true;
  return false;
};

const isCentreLine = (line, index = 0) => index <= 2 || isLetterTitle(line);

/** Style for one logical line of the stored letter text. */
const lineStyle = (line, index = 0) => {
  const text = String(line || '').trim();
  const title = isLetterTitle(text);
  const bold = isBoldLine(line, index);
  const align = isCentreLine(line, index) ? 'center' : /^Date:/i.test(text) ? 'right' : 'left';
  const size = index <= 2 || title || bold ? 24 : 22;
  return { bold, align, size };
};

/** Greedy wrap that never breaks a single long word unless it has to. */
const wrapLine = (line, width) => {
  const text = String(line || '');
  const limit = Math.max(10, Number(width) || 88);
  if (text.length <= limit) return [text];

  const words = text.split(/\s+/);
  const out = [];
  let current = '';
  words.forEach((word) => {
    if (!current) {
      current = word;
      return;
    }
    if (current.length + 1 + word.length <= limit) {
      current += ` ${word}`;
    } else {
      out.push(current);
      current = word;
    }
  });
  if (current) out.push(current);

  // A single very long word still has to fit inside the page margin.
  return out.flatMap((part) => {
    if (part.length <= limit) return [part];
    const chunks = [];
    for (let i = 0; i < part.length; i += limit) chunks.push(part.slice(i, i + limit));
    return chunks;
  });
};

// -------------------------------------------------------------------- DOCX

const path = require('path');
const fs = require('fs');
const zlib = require('zlib');

let _letterheadCache = null;
const loadLetterhead = () => {
  if (_letterheadCache) return _letterheadCache;
  // Exact uploaded official letterhead image (stored as a permanent asset, unmodified).
  const imgPath = path.join(__dirname, '..', 'assets', 'Education_Ethics_Excellence.png');
  const png = fs.readFileSync(imgPath);
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  // The uploaded image is a full-page portrait asset whose official header artwork
  // sits at the top. Render only that header area (no image redesign/recolor).
  // The original image bytes are embedded unchanged in generated documents.
  const cropTop = 0;
  const cropBottom = 0.828; // hide blank lower area of the original image asset
  const displayHeight = Math.round(height * (1 - cropTop - cropBottom));
  // decode PNG to raw RGB for PDF embedding
  let off = 8;
  const parts = [];
  while (off < png.length) {
    const len = png.readUInt32BE(off);
    const type = png.toString('ascii', off + 4, off + 8);
    if (type === 'IDAT') parts.push(png.slice(off + 8, off + 8 + len));
    off = off + 12 + len;
    if (type === 'IEND') break;
  }
  const data = zlib.inflateSync(Buffer.concat(parts));
  const rowBytes = width * 4;
  const stride = rowBytes + 1;
  const paeth = (a, b, c) => { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); return pa <= pb && pa <= pc ? a : pb <= pc ? b : c; };
  const rgb = Buffer.alloc(width * height * 3);
  let prev = Buffer.alloc(rowBytes);
  for (let y = 0; y < height; y++) {
    const filter = data[y * stride];
    const row = data.slice(y * stride + 1, (y + 1) * stride);
    const recon = Buffer.alloc(rowBytes);
    for (let x = 0; x < rowBytes; x++) {
      const a = x >= 4 ? recon[x - 4] : 0;
      const bv = prev[x];
      const c = x >= 4 ? prev[x - 4] : 0;
      let v;
      if (filter === 0) v = row[x];
      else if (filter === 1) v = (row[x] + a) & 255;
      else if (filter === 2) v = (row[x] + bv) & 255;
      else if (filter === 3) v = (row[x] + Math.floor((a + bv) / 2)) & 255;
      else v = (row[x] + paeth(a, bv, c)) & 255;
      recon[x] = v;
    }
    for (let x = 0; x < width; x++) {
      const si = x * 4;
      const di = (y * width + x) * 3;
      rgb[di] = recon[si]; rgb[di + 1] = recon[si + 1]; rgb[di + 2] = recon[si + 2];
    }
    prev = recon;
  }
  _letterheadCache = { png, width, height, rgb, cropTop, cropBottom, displayWidth: width, displayHeight };
  return _letterheadCache;
};

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c;
  }
  return table;
})();

const crc32 = (buffer) => {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
};

const dosDateTime = () => {
  const now = new Date();
  const time = ((now.getHours() & 0x1f) << 11) | ((now.getMinutes() & 0x3f) << 5) | (Math.floor(now.getSeconds() / 2) & 0x1f);
  const date = (((now.getFullYear() - 1980) & 0x7f) << 9) | (((now.getMonth() + 1) & 0x0f) << 5) | (now.getDate() & 0x1f);
  return { time, date };
};

/** Build a store-only (method 0) ZIP archive from `{ name, data }` entries. */
const buildZip = (entries) => {
  const { time, date } = dosDateTime();
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  entries.forEach((entry) => {
    const name = Buffer.from(entry.name, 'utf8');
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data), 'utf8');
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, name, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, name);

    offset += local.length + name.length + data.length;
  });

  const centralDirectory = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirectory, end]);
};

const escapeXml = (text) =>
  String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

const wordParagraph = (text, style, index) => {
  const after = index === 0 ? 120 : 80;
  const pPr =
    '<w:pPr>' +
    (style.align && style.align !== 'left' ? `<w:jc w:val="${style.align === 'center' ? 'center' : 'right'}"/>` : '') +
    `<w:spacing w:after="${after}" w:line="300" w:lineRule="auto"/>` +
    '</w:pPr>';
  if (!text) return `<w:p>${pPr}</w:p>`;
  const rPr =
    '<w:rPr>' +
    '<w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/>' +
    (style.bold ? '<w:b/>' : '') +
    `<w:sz w:val="${style.size}"/><w:szCs w:val="${style.size}"/>` +
    '</w:rPr>';
  return (
    `<w:p>${pPr}` +
    `<w:r>${rPr}<w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r></w:p>`
  );
};

const letterDocx = (content) => {
  const letterhead = loadLetterhead();
  // A4 usable width = page(11906 twips) - left/right margins(1134*2) = 9638 twips.
  // Display the full-width original image but crop the visible area to the header portion
  // (srcRect) so content starts below it. The embedded image file remains the exact original.
  const usableTwips = 11906 - 1134 - 1134;
  const imgWidthEmu = Math.round(usableTwips * 635); // 1 twip = 635 EMU
  const fullHeightEmu = Math.round(imgWidthEmu * (letterhead.height / letterhead.width));
  const visibleRatio = 1 - letterhead.cropTop - letterhead.cropBottom; // top header portion
  const imgHeightEmu = Math.round(fullHeightEmu * visibleRatio);
  // srcRect values are in 1/1000 of a percent
  const cropTopPct = Math.round(letterhead.cropTop * 100000);
  const cropBottomPct = Math.round(letterhead.cropBottom * 100000);

  const lines = String(content || '').replace(/\r\n/g, '\n').split('\n');
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  // Keep stored letter content unchanged. For rendering, skip the duplicated
  // college/department text lines because the official letterhead image already contains them.
  const renderStart = (lines.length >= 3) ? 2 : 0;
  const body = lines.slice(renderStart).map((line, index) => wordParagraph(line, lineStyle(line, index + renderStart), index)).join('');

  const document =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:document xmlns:wpc="http://schemas.microsoft.com/office/word/2010/wordprocessingCanvas" ' +
    'xmlns:cx="http://schemas.microsoft.com/office/drawing/2014/chartex" ' +
    'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" ' +
    'xmlns:o="urn:schemas-microsoft-com:office:office" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
    'xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math" ' +
    'xmlns:v="urn:schemas-microsoft-com:vml" ' +
    'xmlns:wp14="http://schemas.microsoft.com/office/word/2010/wordprocessingDrawing" ' +
    'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" ' +
    'xmlns:w10="urn:schemas-microsoft-com:office:word" ' +
    'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ' +
    'xmlns:wpg="http://schemas.microsoft.com/office/word/2010/wordprocessingGroup" ' +
    'xmlns:wpi="http://schemas.microsoft.com/office/word/2010/wordprocessingInk" ' +
    'xmlns:wne="http://schemas.microsoft.com/office/word/2006/wordml" ' +
    'xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape" ' +
    'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
    'xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" ' +
    'mc:Ignorable="w14 wp14">' +
    `<w:body>${body}` +
    '<w:sectPr>' +
    '<w:headerReference w:type="default" r:id="rId2"/>' +
    '<w:pgSz w:w="11906" w:h="16838"/>' +
    '<w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="280" w:footer="708" w:gutter="0"/>' +
    '</w:sectPr>' +
    '</w:body></w:document>';

  const headerXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:hdr xmlns:wpc="http://schemas.microsoft.com/office/word/2010/wordprocessingCanvas" ' +
    'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" ' +
    'xmlns:o="urn:schemas-microsoft-com:office:office" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
    'xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math" ' +
    'xmlns:v="urn:schemas-microsoft-com:vml" ' +
    'xmlns:wp14="http://schemas.microsoft.com/office/word/2010/wordprocessingDrawing" ' +
    'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" ' +
    'xmlns:w10="urn:schemas-microsoft-com:office:word" ' +
    'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ' +
    'xmlns:wpg="http://schemas.microsoft.com/office/word/2010/wordprocessingGroup" ' +
    'xmlns:wpi="http://schemas.microsoft.com/office/word/2010/wordprocessingInk" ' +
    'xmlns:wne="http://schemas.microsoft.com/office/word/2006/wordml" ' +
    'xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape" ' +
    'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
    'xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" ' +
    'mc:Ignorable="w14 wp14">' +
    '<w:p><w:pPr><w:jc w:val="center"/><w:spacing w:after="0" w:before="0"/></w:pPr>' +
    '<w:r><w:rPr><w:noProof/></w:rPr>' +
    '<w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0">' +
    `<wp:extent cx="${imgWidthEmu}" cy="${imgHeightEmu}"/>` +
    '<wp:effectExtent l="0" t="0" r="0" b="0"/>' +
    '<wp:docPr id="1" name="College Letterhead"/>' +
    '<wp:cNvGraphicFramePr><a:graphicFrameLocks xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" noChangeAspect="1"/></wp:cNvGraphicFramePr>' +
    '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
    '<pic:pic>' +
    '<pic:nvPicPr><pic:cNvPr id="0" name="letterhead.png"/><pic:cNvPicPr><a:picLocks noChangeAspect="1" noChangeArrowheads="1"/></pic:cNvPicPr></pic:nvPicPr>' +
    '<pic:blipFill><a:blip r:embed="rId1"><a:extLst><a:ext uri="{28A0092B-C50C-407E-A947-70E740481C1C}"><a14:useLocalDpi xmlns:a14="http://schemas.microsoft.com/office/drawing/2010/main" val="0"/></a:ext></a:extLst></a:blip><a:srcRect t="' + cropTopPct + '" b="' + cropBottomPct + '"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>' +
    `<pic:spPr bwMode="auto"><a:xfrm><a:off x="0" y="0"/><a:ext cx="${imgWidthEmu}" cy="${imgHeightEmu}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></pic:spPr>` +
    '</pic:pic>' +
    '</a:graphicData></a:graphic>' +
    '</wp:inline></w:drawing>' +
    '</w:r></w:p></w:hdr>';

  const styles =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    '<w:docDefaults><w:rPrDefault><w:rPr>' +
    '<w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/>' +
    '<w:sz w:val="22"/><w:szCs w:val="22"/>' +
    '</w:rPr></w:rPrDefault><w:pPrDefault><w:pPr>' +
    '<w:spacing w:after="80" w:line="300" w:lineRule="auto"/>' +
    '</w:pPr></w:pPrDefault></w:docDefaults>' +
    '<w:style w:type="paragraph" w:default="1" w:styleId="Normal">' +
    '<w:name w:val="Normal"/>' +
    '<w:pPr><w:spacing w:after="80" w:line="300" w:lineRule="auto"/></w:pPr>' +
    '<w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr>' +
    '</w:style>' +
    '</w:styles>';

  const contentTypes =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Default Extension="png" ContentType="image/png"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
    '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
    '<Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>' +
    '</Types>';

  const rootRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
    '</Relationships>';

  const documentRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>' +
    '</Relationships>';

  const headerRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/letterhead.png"/>' +
    '</Relationships>';

  return buildZip([
    { name: '[Content_Types].xml', data: contentTypes },
    { name: '_rels/.rels', data: rootRels },
    { name: 'word/document.xml', data: document },
    { name: 'word/_rels/document.xml.rels', data: documentRels },
    { name: 'word/styles.xml', data: styles },
    { name: 'word/header1.xml', data: headerXml },
    { name: 'word/_rels/header1.xml.rels', data: headerRels },
    { name: 'word/media/letterhead.png', data: letterhead.png },
  ]);
};

// --------------------------------------------------------------------- PDF

const pdfEscape = (text) => String(text || '').replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');

const textWidth = (text, size, bold) => String(text || '').length * size * (bold ? 0.52 : 0.5);
const maxCharsFor = (size, bold) => Math.floor((PDF_PAGE_WIDTH - PDF_MARGIN * 2) / (size * (bold ? 0.52 : 0.5)));
const lineHeightFor = (size) => Math.round(Number(size || 11) * 1.45);

/**
 * Turn the frozen plain text into styled lines, wrapped to the printable width.
 * Empty lines are kept so paragraph spacing matches the Word file.
 * When a letterhead image is used, the first two text lines (college name and
 * department name) are skipped because they are already in the official header.
 */
const paginate = (content, options = {}) => {
  const hasLetterhead = Boolean(options.hasLetterhead);
  const headerHeight = Number(options.headerHeight || 0);
  const rawLines = stripNonAscii(content).replace(/\r\n/g, '\n').split('\n');
  while (rawLines.length && rawLines[rawLines.length - 1] === '') rawLines.pop();
  // Keep stored letter content unchanged; skip duplicated college/department heading
  // lines at render time because the official letterhead image already contains them.
  const startIndex = hasLetterhead && rawLines.length >= 3 ? 2 : 0;
  const contentStartY = PDF_PAGE_HEIGHT - PDF_MARGIN - (hasLetterhead ? headerHeight : 0);

  const wrapped = [];
  rawLines.slice(startIndex).forEach((line, index) => {
    const originalIndex = index + startIndex;
    const style = lineStyle(line, originalIndex);
    const size = style.size / 2;
    const height = lineHeightFor(size);
    if (!String(line).trim()) {
      wrapped.push({ text: '', bold: false, size, align: 'left', height });
      return;
    }
    wrapLine(line, maxCharsFor(size, style.bold)).forEach((part, partIndex) => {
      wrapped.push({
        text: part,
        bold: style.bold,
        size,
        align: partIndex === 0 ? style.align : 'left',
        height,
      });
    });
  });

  const pages = [];
  let page = [];
  let y = contentStartY;
  wrapped.forEach((line) => {
    const minY = PDF_MARGIN;
    if (y - line.height < minY) {
      pages.push(page);
      page = [];
      y = PDF_PAGE_HEIGHT - PDF_MARGIN; // continuation pages: no letterhead, normal top margin
    }
    page.push({ ...line, y });
    y -= line.height;
  });
  if (page.length) pages.push(page);
  return pages.length ? pages : [[{ text: '', bold: false, size: 11, align: 'left', height: 16, y: contentStartY }]];
};

const pageContentStream = (lines) => {
  const parts = ['BT'];
  lines.forEach((line) => {
    if (line.text) {
      const font = line.bold ? '/F2' : '/F1';
      const width = textWidth(line.text, line.size, line.bold);
      let x = PDF_MARGIN;
      if (line.align === 'center') x = (PDF_PAGE_WIDTH - width) / 2;
      else if (line.align === 'right') x = PDF_PAGE_WIDTH - PDF_MARGIN - width;
      parts.push(`${font} ${line.size} Tf`);
      parts.push(`1 0 0 1 ${x.toFixed(2)} ${line.y.toFixed(2)} Tm`);
      parts.push(`(${pdfEscape(line.text)}) Tj`);
    }
  });
  parts.push('ET');
  return parts.join('\n');
};

const letterPdf = (content) => {
  const letterhead = loadLetterhead();
  const printableWidth = PDF_PAGE_WIDTH - PDF_MARGIN * 2;
  const headerDrawWidth = printableWidth;
  const headerDrawHeight = headerDrawWidth * (letterhead.displayHeight / letterhead.displayWidth);
  const headerGap = 8;
  const headerBlockHeight = headerDrawHeight + headerGap;

  const pages = paginate(content, { hasLetterhead: true, headerHeight: headerBlockHeight });
  const pageCount = pages.length;

  const catalogNum = 1;
  const pagesNum = 2;
  const firstPageNum = 3;
  const firstContentNum = firstPageNum + pageCount;
  const regularFontNum = firstContentNum + pageCount;
  const boldFontNum = regularFontNum + 1;
  const letterheadImageNum = regularFontNum + 2;
  const maxObject = letterheadImageNum;

  const objects = new Map();

  objects.set(catalogNum, `<< /Type /Catalog /Pages ${pagesNum} 0 R >>`);

  const kids = pages.map((_, i) => `${firstPageNum + i} 0 R`).join(' ');
  objects.set(pagesNum, `<< /Type /Pages /Kids [${kids}] /Count ${pageCount} >>`);

  pages.forEach((lines, i) => {
    const pageNum = firstPageNum + i;
    const contentNum = firstContentNum + i;
    const drawHeader = i === 0;
    const xObject = drawHeader ? ` /XObject << /Im1 ${letterheadImageNum} 0 R >>` : '';
    objects.set(
      pageNum,
      `<< /Type /Page /Parent ${pagesNum} 0 R /MediaBox [0 0 ${PDF_PAGE_WIDTH} ${PDF_PAGE_HEIGHT}] ` +
        `/Resources << /Font << /F1 ${regularFontNum} 0 R /F2 ${boldFontNum} 0 R >>${xObject} >> ` +
        `/Contents ${contentNum} 0 R >>`
    );

    const textStream = pageContentStream(lines);
    let stream;
    if (drawHeader) {
      // Place the official letterhead at top of first page, preserving aspect ratio.
      // Clip/crop bottom white area by showing only the header portion of the source image.
      const x = PDF_MARGIN;
      const y = PDF_PAGE_HEIGHT - PDF_MARGIN - headerDrawHeight;
      // Use a clipping rectangle and scale full image so the visible top portion fills it.
      const fullDrawHeight = headerDrawWidth * (letterhead.height / letterhead.width);
      const yFull = PDF_PAGE_HEIGHT - PDF_MARGIN - fullDrawHeight;
      stream = [
        'q',
        `${x.toFixed(2)} ${y.toFixed(2)} ${headerDrawWidth.toFixed(2)} ${headerDrawHeight.toFixed(2)} re W n`,
        `${headerDrawWidth.toFixed(2)} 0 0 ${fullDrawHeight.toFixed(2)} ${x.toFixed(2)} ${yFull.toFixed(2)} cm`,
        '/Im1 Do',
        'Q',
        textStream,
      ].join('\n');
    } else {
      stream = textStream;
    }
    const streamBuffer = Buffer.from(stream, 'latin1');
    objects.set(
      contentNum,
      { header: `<< /Length ${streamBuffer.length} >>\nstream\n`, stream: streamBuffer, footer: '\nendstream' }
    );
  });

  objects.set(regularFontNum, '<< /Type /Font /Subtype /Type1 /BaseFont /Times-Roman /Encoding /WinAnsiEncoding >>');
  objects.set(boldFontNum, '<< /Type /Font /Subtype /Type1 /BaseFont /Times-Bold /Encoding /WinAnsiEncoding >>');

  // Embed the original uploaded PNG header image as an RGB image XObject.
  // Raw RGB is deflated; alpha is not used (image has no transparency).
  const compressedRgb = zlib.deflateSync(letterhead.rgb);
  objects.set(letterheadImageNum, {
    header: `<< /Type /XObject /Subtype /Image /Width ${letterhead.width} /Height ${letterhead.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${compressedRgb.length} >>\nstream\n`,
    stream: compressedRgb,
    footer: '\nendstream',
  });

  const header = Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'latin1');
  const chunks = [header];
  let offset = header.length;
  const offsets = new Array(maxObject + 1).fill(0);

  for (let num = 1; num <= maxObject; num += 1) {
    offsets[num] = offset;
    const obj = objects.get(num);
    let buffer;
    if (obj && typeof obj === 'object' && obj.stream) {
      const objHeader = Buffer.from(`${num} 0 obj\n${obj.header}`, 'latin1');
      const objFooter = Buffer.from(`${obj.footer}\nendobj\n`, 'latin1');
      buffer = Buffer.concat([objHeader, obj.stream, objFooter]);
    } else {
      const body = typeof obj === 'string' ? obj : '<< >>';
      buffer = Buffer.from(`${num} 0 obj\n${body}\nendobj\n`, 'latin1');
    }
    chunks.push(buffer);
    offset += buffer.length;
  }

  const xrefOffset = offset;
  let xref = `xref\n0 ${maxObject + 1}\n0000000000 65535 f \n`;
  for (let num = 1; num <= maxObject; num += 1) {
    xref += `${String(offsets[num]).padStart(10, '0')} 00000 n \n`;
  }
  const trailer =
    `trailer\n<< /Size ${maxObject + 1} /Root ${catalogNum} 0 R >>\n` +
    `startxref\n${xrefOffset}\n%%EOF\n`;

  chunks.push(Buffer.from(xref + trailer, 'latin1'));
  return Buffer.concat(chunks);
};

const reportColumnLabel = (column) =>
  String(column || '')
    .replace(/([A-Z])/g, ' $1')
    .replace(/_/g, ' ')
    .replace(/Id$/, ' ID')
    .replace(/^\w/, (c) => c.toUpperCase())
    .trim();

const safeFilePart = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'report';

const buildReportMetaLines = (title, filters = {}, total = 0) => {
  const lines = [
    `Report: ${title}`,
    `Generated on: ${new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour12: true })} (IST)`,
    `Total matching records: ${total}`,
  ];
  const filterParts = Object.entries(filters)
    .filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== '' && String(v) !== 'all')
    .map(([k, v]) => `${reportColumnLabel(k)}: ${v}`);
  lines.push(`Filters: ${filterParts.length ? filterParts.join(' | ') : 'None'}`);
  lines.push('');
  return lines;
};

const chunk = (arr, size) => { const out=[]; for(let i=0;i<arr.length;i+=size) out.push(arr.slice(i,i+size)); return out; };

const reportDocx = ({ title, columns = [], rows = [], filters = {} }) => {
  const letterhead = loadLetterhead();
  const usableTwips = 11906 - 1134 - 1134;
  const imgWidthEmu = Math.round(usableTwips * 635);
  const fullHeightEmu = Math.round(imgWidthEmu * (letterhead.height / letterhead.width));
  const visibleRatio = 1 - letterhead.cropTop - letterhead.cropBottom;
  const imgHeightEmu = Math.round(fullHeightEmu * visibleRatio);
  const cropTopPct = Math.round(letterhead.cropTop * 100000);
  const cropBottomPct = Math.round(letterhead.cropBottom * 100000);

  const esc = escapeXml;
  const p = (text, opts={}) => {
    const bold = opts.bold ? '<w:b/>' : '';
    const size = opts.size || 20;
    const jc = opts.center ? '<w:jc w:val="center"/>' : '';
    const shd = opts.shade ? `<w:shd w:val="clear" w:color="auto" w:fill="${opts.shade}"/>` : '';
    return `<w:p><w:pPr>${jc}<w:spacing w:after="80" w:before="0" w:line="240" w:lineRule="auto"/>${shd}</w:pPr><w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/>${bold}<w:sz w:val="${size}"/><w:szCs w:val="${size}"/></w:rPr><w:t xml:space="preserve">${esc(text ?? '')}</w:t></w:r></w:p>`;
  };

  const meta = buildReportMetaLines(title, filters, rows.length);
  const headers = columns.map((c) => reportColumnLabel(c));

  const cell = (text, opts={}) => {
    const widthPct = Math.floor(5000 / Math.max(columns.length, 1));
    return `<w:tc><w:tcPr><w:tcW w:w="${widthPct}" w:type="pct"/>${opts.shade ? `<w:shd w:val="clear" w:color="auto" w:fill="${opts.shade}"/>` : ''}<w:vAlign w:val="top"/></w:tcPr>${p(text, {bold:opts.bold,size:opts.size||18,center:opts.center})}</w:tc>`;
  };
  const rowXml = (vals, opts={}) => `<w:tr>${vals.map((v)=>cell(v,opts)).join('')}</w:tr>`;

  const tableRows = [
    rowXml(headers, {bold:true, shade:'D9E2F3', size:18, center:true}),
    ...rows.map((r, idx) => rowXml(columns.map((c)=> {
      const v=r[c]; return v===undefined||v===null?'':String(v);
    }), {size:17, shade: idx%2===1?'F7F9FC':undefined}))
  ];

  // Word can choke on gigantic single tables; chunk if huge.
  const chunksArr = chunk(tableRows.slice(1), 400);
  const tables = (chunksArr.length ? chunksArr : [[]]).map((bodyRows, i) => {
    const hdr = rowXml(headers, {bold:true, shade:'D9E2F3', size:18, center:true});
    return `<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="pct"/><w:tblBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="999999"/><w:left w:val="single" w:sz="4" w:space="0" w:color="999999"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="999999"/><w:right w:val="single" w:sz="4" w:space="0" w:color="999999"/><w:insideH w:val="single" w:sz="4" w:space="0" w:color="999999"/><w:insideV w:val="single" w:sz="4" w:space="0" w:color="999999"/></w:tblBorders></w:tblPr><w:tblGrid>${columns.map(()=>'<w:gridCol w:w="1200"/>').join('')}</w:tblGrid>${hdr}${bodyRows.join('')}</w:tbl>${i < chunksArr.length-1 ? '<w:p/>' : ''}`;
  }).join('');

  const body = [
    p(title, {bold:true,size:28,center:true}),
    ...meta.map((l)=>p(l,{size:18})),
    tables || p('No records found for the selected filters.', {size:20}),
  ].join('');

  const document =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:document xmlns:wpc="http://schemas.microsoft.com/office/word/2010/wordprocessingCanvas" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:wp14="http://schemas.microsoft.com/office/word/2010/wordprocessingDrawing" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:w10="urn:schemas-microsoft-com:office:word" xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:wpg="http://schemas.microsoft.com/office/word/2010/wordprocessingGroup" xmlns:wpi="http://schemas.microsoft.com/office/word/2010/wordprocessingInk" xmlns:wne="http://schemas.microsoft.com/office/word/2006/wordml" xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" mc:Ignorable="w14 wp14">' +
    `<w:body>${body}` +
    '<w:sectPr><w:headerReference w:type="default" r:id="rId2"/>' +
    '<w:pgSz w:w="11906" w:h="16838"/>' +
    '<w:pgMar w:top="1134" w:right="720" w:bottom="1134" w:left="720" w:header="280" w:footer="708" w:gutter="0"/>' +
    '</w:sectPr></w:body></w:document>';

  const headerXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:hdr xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" mc:Ignorable="wp14">' +
    '<w:p><w:pPr><w:jc w:val="center"/><w:spacing w:after="0" w:before="0"/></w:pPr><w:r><w:rPr><w:noProof/></w:rPr>' +
    '<w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0">' +
    `<wp:extent cx="${imgWidthEmu}" cy="${imgHeightEmu}"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:docPr id="1" name="College Letterhead"/>` +
    '<wp:cNvGraphicFramePr><a:graphicFrameLocks xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" noChangeAspect="1"/></wp:cNvGraphicFramePr>' +
    '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic>' +
    '<pic:nvPicPr><pic:cNvPr id="0" name="letterhead.png"/><pic:cNvPicPr><a:picLocks noChangeAspect="1" noChangeArrowheads="1"/></pic:cNvPicPr></pic:nvPicPr>' +
    '<pic:blipFill><a:blip r:embed="rId1"/><a:srcRect t="' + cropTopPct + '" b="' + cropBottomPct + '"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>' +
    `<pic:spPr bwMode="auto"><a:xfrm><a:off x="0" y="0"/><a:ext cx="${imgWidthEmu}" cy="${imgHeightEmu}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></pic:spPr>` +
    '</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p></w:hdr>';

  const styles = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr></w:rPrDefault></w:docDefaults></w:styles>';
  const contentTypes = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/></Types>';
  const rootRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>';
  const documentRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/></Relationships>';
  const headerRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/letterhead.png"/></Relationships>';

  return buildZip([
    { name: '[Content_Types].xml', data: contentTypes },
    { name: '_rels/.rels', data: rootRels },
    { name: 'word/document.xml', data: document },
    { name: 'word/_rels/document.xml.rels', data: documentRels },
    { name: 'word/styles.xml', data: styles },
    { name: 'word/header1.xml', data: headerXml },
    { name: 'word/_rels/header1.xml.rels', data: headerRels },
    { name: 'word/media/letterhead.png', data: letterhead.png },
  ]);
};

const reportPdf = ({ title, columns = [], rows = [], filters = {} }) => {
  const letterhead = loadLetterhead();
  const printableWidth = PDF_PAGE_WIDTH - PDF_MARGIN * 2;
  const headerDrawWidth = printableWidth;
  const headerDrawHeight = headerDrawWidth * (letterhead.displayHeight / letterhead.displayWidth);
  const headerGap = 8;
  const headerBlockHeight = headerDrawHeight + headerGap;

  const lines = [];
  const push = (text, opts={}) => lines.push({ text: String(text ?? ''), ...opts });
  push(title, { bold: true, size: 14, align: 'center' });
  buildReportMetaLines(title, filters, rows.length).forEach((l) => push(l, { size: 9 }));
  // table header
  const headers = columns.map((c) => reportColumnLabel(c));
  const colW = Math.max(8, Math.floor(95 / Math.max(headers.length, 1)));
  const fmtRow = (vals) => vals.map((v) => { const s=String(v??''); return s.length>colW ? s.slice(0,colW-1)+'?' : s.padEnd(colW,' '); }).join(' ');
  push(fmtRow(headers), { mono: true, bold: true, size: 7 });
  push('-'.repeat(Math.min(120, headers.length * (colW+1))), { mono: true, size: 7 });
  rows.forEach((r) => push(fmtRow(columns.map((c)=>r[c]??'')), { mono:true, size: 7 }));
  if (!rows.length) push('No records found for the selected filters.', { size: 10 });

  // paginate into PDF pages (simple)
  const pages = [];
  let page = [];
  let y = PDF_PAGE_HEIGHT - PDF_MARGIN - headerBlockHeight;
  const addPage = () => { pages.push(page); page=[]; y = PDF_PAGE_HEIGHT - PDF_MARGIN; };
  lines.forEach((line) => {
    const size = line.size || 9;
    const lh = lineHeightFor(size);
    const maxChars = Math.max(20, Math.floor(printableWidth / (size * (line.mono ? 0.52 : (line.bold ? 0.52 : 0.5)))));
    const parts = wrapLine(line.text, maxChars);
    parts.forEach((part) => {
      if (y - lh < PDF_MARGIN) addPage();
      page.push({ text: part, bold: !!line.bold, size, align: line.align || 'left', height: lh, y });
      y -= lh;
    });
  });
  if (page.length) pages.push(page);
  const finalPages = pages.length ? pages : [[{ text: '', bold:false,size:11,align:'left',height:16,y:PDF_PAGE_HEIGHT-PDF_MARGIN-headerBlockHeight }]];

  // build PDF objects (reuse same structure as letterPdf)
  const catalogNum = 1; const pagesNum = 2; const firstPageNum = 3;
  const pageCount = finalPages.length;
  const firstContentNum = firstPageNum + pageCount;
  const regularFontNum = firstContentNum + pageCount;
  const boldFontNum = regularFontNum + 1;
  const monoFontNum = regularFontNum + 2;
  const letterheadImageNum = regularFontNum + 3;
  const maxObject = letterheadImageNum;
  const objects = new Map();
  objects.set(catalogNum, `<< /Type /Catalog /Pages ${pagesNum} 0 R >>`);
  const kids = finalPages.map((_, i) => `${firstPageNum + i} 0 R`).join(' ');
  objects.set(pagesNum, `<< /Type /Pages /Kids [${kids}] /Count ${pageCount} >>`);

  finalPages.forEach((plines, i) => {
    const pageNum = firstPageNum + i;
    const contentNum = firstContentNum + i;
    const drawHeader = i === 0;
    const xObject = drawHeader ? ` /XObject << /Im1 ${letterheadImageNum} 0 R >>` : '';
    objects.set(pageNum, `<< /Type /Page /Parent ${pagesNum} 0 R /MediaBox [0 0 ${PDF_PAGE_WIDTH} ${PDF_PAGE_HEIGHT}] /Resources << /Font << /F1 ${regularFontNum} 0 R /F2 ${boldFontNum} 0 R /F3 ${monoFontNum} 0 R >>${xObject} >> /Contents ${contentNum} 0 R >>`);
    const parts = ['BT'];
    plines.forEach((line) => {
      if (!line.text) return;
      const font = line.mono ? '/F3' : (line.bold ? '/F2' : '/F1');
      const width = textWidth(line.text, line.size, line.bold || line.mono);
      let x = PDF_MARGIN;
      if (line.align === 'center') x = (PDF_PAGE_WIDTH - width) / 2;
      else if (line.align === 'right') x = PDF_PAGE_WIDTH - PDF_MARGIN - width;
      parts.push(`${font} ${line.size} Tf`);
      parts.push(`1 0 0 1 ${x.toFixed(2)} ${line.y.toFixed(2)} Tm`);
      parts.push(`(${pdfEscape(line.text)}) Tj`);
    });
    parts.push('ET');
    let stream = parts.join('\n');
    if (drawHeader) {
      const x = PDF_MARGIN;
      const y = PDF_PAGE_HEIGHT - PDF_MARGIN - headerDrawHeight;
      const fullDrawHeight = headerDrawWidth * (letterhead.height / letterhead.width);
      const yFull = PDF_PAGE_HEIGHT - PDF_MARGIN - fullDrawHeight;
      stream = ['q', `${x.toFixed(2)} ${y.toFixed(2)} ${headerDrawWidth.toFixed(2)} ${headerDrawHeight.toFixed(2)} re W n`, `${headerDrawWidth.toFixed(2)} 0 0 ${fullDrawHeight.toFixed(2)} ${x.toFixed(2)} ${yFull.toFixed(2)} cm`, '/Im1 Do', 'Q', stream].join('\n');
    }
    const streamBuffer = Buffer.from(stream, 'latin1');
    objects.set(contentNum, { header: `<< /Length ${streamBuffer.length} >>\nstream\n`, stream: streamBuffer, footer: '\nendstream' });
  });

  objects.set(regularFontNum, '<< /Type /Font /Subtype /Type1 /BaseFont /Times-Roman /Encoding /WinAnsiEncoding >>');
  objects.set(boldFontNum, '<< /Type /Font /Subtype /Type1 /BaseFont /Times-Bold /Encoding /WinAnsiEncoding >>');
  objects.set(monoFontNum, '<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>');
  const compressedRgb = zlib.deflateSync(letterhead.rgb);
  objects.set(letterheadImageNum, { header: `<< /Type /XObject /Subtype /Image /Width ${letterhead.width} /Height ${letterhead.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${compressedRgb.length} >>\nstream\n`, stream: compressedRgb, footer: '\nendstream' });

  const header = Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'latin1');
  const chunksBuf = [header]; let offset = header.length; const offsets = new Array(maxObject + 1).fill(0);
  for (let num = 1; num <= maxObject; num += 1) {
    offsets[num] = offset; const obj = objects.get(num); let buffer;
    if (obj && typeof obj === 'object' && obj.stream) {
      buffer = Buffer.concat([Buffer.from(`${num} 0 obj\n${obj.header}`, 'latin1'), obj.stream, Buffer.from(`${obj.footer}\nendobj\n`, 'latin1')]);
    } else { buffer = Buffer.from(`${num} 0 obj\n${typeof obj==='string'?obj:'<< >>'}\nendobj\n`, 'latin1'); }
    chunksBuf.push(buffer); offset += buffer.length;
  }
  const xrefOffset = offset; let xref = `xref\n0 ${maxObject + 1}\n0000000000 65535 f \n`;
  for (let num = 1; num <= maxObject; num += 1) xref += `${String(offsets[num]).padStart(10, '0')} 00000 n \n`;
  const trailer = `trailer\n<< /Size ${maxObject + 1} /Root ${catalogNum} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  chunksBuf.push(Buffer.from(xref + trailer, 'latin1'));
  return Buffer.concat(chunksBuf);
};

const escXml = (value) => String(value ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&apos;');
const colRef = (idx) => { let n = idx + 1, s=''; while(n>0){ const m=(n-1)%26; s=String.fromCharCode(65+m)+s; n=Math.floor((n-1)/26);} return s; };
const reportXlsx = ({ title, columns, rows, filters = {} }) => {
  const stamp = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour12: true });
  const filterText = Object.entries(filters).filter(([,v]) => v !== undefined && v !== null && String(v).trim() !== '').map(([k,v]) => `${k}=${v}`).join(', ') || 'None';
  const headerRows = [['Hindusthan College of Engineering and Technology'],[title],[`Generated: ${stamp} (IST)`],[`Filters: ${filterText}`],[],columns.map((c) => reportColumnLabel(c))];
  const bodyRows = rows.map((row) => columns.map((c) => row[c] ?? ''));
  const all = [...headerRows, ...bodyRows];
  const sheetRows = all.map((cells, rIdx) => `<row r="${rIdx + 1}">${cells.map((cell, cIdx) => {
    const ref = `${colRef(cIdx)}${rIdx + 1}`;
    const v = cell === null || cell === undefined ? '' : cell;
    if (typeof v === 'number' && Number.isFinite(v)) return `<c r="${ref}"><v>${v}</v></c>`;
    const s = String(v);
    if (s !== '' && /^-?\d+(\.\d+)?$/.test(s) && s.length < 16) return `<c r="${ref}"><v>${s}</v></c>`;
    return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${escXml(s)}</t></is></c>`;
  }).join('')}</row>`).join('');
  const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheetRows}</sheetData></worksheet>`;
  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Report" sheetId="1" r:id="rId1"/></sheets></workbook>`;
  const wbRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`;
  const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`;
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`;
  return buildZip([
    { name: '[Content_Types].xml', data: Buffer.from(contentTypes, 'utf8') },
    { name: '_rels/.rels', data: Buffer.from(rels, 'utf8') },
    { name: 'xl/workbook.xml', data: Buffer.from(workbookXml, 'utf8') },
    { name: 'xl/_rels/workbook.xml.rels', data: Buffer.from(wbRels, 'utf8') },
    { name: 'xl/worksheets/sheet1.xml', data: Buffer.from(sheetXml, 'utf8') },
  ]);
};

module.exports = { letterDocx, letterPdf, reportDocx, reportPdf, reportXlsx, wrapLine, isBoldLine, lineStyle, stripNonAscii, safeFilePart, reportColumnLabel };
