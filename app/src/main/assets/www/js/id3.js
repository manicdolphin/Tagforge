/* TagForge ID3 engine
 * Reads ID3v1, ID3v2.2, v2.3, v2.4. Writes ID3v2.3 (and ID3v1.1).
 * Works in browsers and Node (module.exports).
 */
(function (G) {
  'use strict';

  // ---------- byte helpers ----------
  const ss = (b, o) => ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f);
  const u32 = (b, o) => ((b[o] << 24) >>> 0) + ((b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]);
  const latin1 = (b, s, e) => {
    let r = '';
    for (let i = s; i < e; i += 8192) r += String.fromCharCode.apply(null, b.subarray(i, Math.min(e, i + 8192)));
    return r;
  };
  const dec = {};
  function td(label) { return dec[label] || (dec[label] = new TextDecoder(label)); }

  function deunsync(b) {
    const out = new Uint8Array(b.length);
    let j = 0;
    for (let i = 0; i < b.length; i++) {
      out[j++] = b[i];
      if (b[i] === 0xff && b[i + 1] === 0x00) i++;
    }
    return out.subarray(0, j);
  }

  // index of terminator (start) for encoding, or -1
  function findTerm(b, s, e, enc) {
    if (enc === 1 || enc === 2) {
      for (let i = s; i + 1 < e; i += 2) if (b[i] === 0 && b[i + 1] === 0) return i;
      return -1;
    }
    for (let i = s; i < e; i++) if (b[i] === 0) return i;
    return -1;
  }
  const termLen = enc => (enc === 1 || enc === 2 ? 2 : 1);

  function decodeOne(b, s, e, enc) {
    if (e <= s) return '';
    switch (enc) {
      case 0: return latin1(b, s, e);
      case 3: return td('utf-8').decode(b.subarray(s, e));
      case 2: return td('utf-16be').decode(b.subarray(s, e));
      case 1: {
        if (b[s] === 0xfe && b[s + 1] === 0xff) return td('utf-16be').decode(b.subarray(s + 2, e));
        if (b[s] === 0xff && b[s + 1] === 0xfe) return td('utf-16le').decode(b.subarray(s + 2, e));
        return td('utf-16le').decode(b.subarray(s, e));
      }
      default: return latin1(b, s, e);
    }
  }
  // decode possibly-multiple null separated strings
  function decodeList(b, s, e, enc) {
    const out = [];
    let p = s;
    while (p < e) {
      const t = findTerm(b, p, e, enc);
      const end = t < 0 ? e : t;
      out.push(decodeOne(b, p, end, enc));
      if (t < 0) break;
      p = t + termLen(enc);
    }
    while (out.length > 1 && out[out.length - 1] === '') out.pop();
    return out.map(x => x.replace(/\u0000+$/g, ''));
  }

  // ---------- v2.2 -> v2.3 id mapping ----------
  const ID22 = {
    TT1: 'TIT1', TT2: 'TIT2', TT3: 'TIT3', TP1: 'TPE1', TP2: 'TPE2', TP3: 'TPE3', TP4: 'TPE4', TCM: 'TCOM', TXT: 'TEXT',
    TAL: 'TALB', TPA: 'TPOS', TRK: 'TRCK', TYE: 'TYER', TDA: 'TDAT', TIM: 'TIME', TCO: 'TCON', TPB: 'TPUB', TRC: 'TSRC',
    TBP: 'TBPM', TKE: 'TKEY', TLA: 'TLAN', TCR: 'TCOP', TEN: 'TENC', TSS: 'TSSE', TOR: 'TORY', TOT: 'TOAL', TOA: 'TOPE',
    TOL: 'TOLY', TMT: 'TMED', TLE: 'TLEN', TXX: 'TXXX', COM: 'COMM', ULT: 'USLT', PIC: 'APIC', WXX: 'WXXX', WAR: 'WOAR',
    WAS: 'WOAS', WAF: 'WOAF', WCM: 'WCOM', WCP: 'WCOP', WPB: 'WPUB', UFI: 'UFID', POP: 'POPM', CNT: 'PCNT', TCP: 'TCMP',
    TS2: 'TSO2', TSA: 'TSOA', TSP: 'TSOP', TST: 'TSOT', TSC: 'TSOC', TOF: 'TOFN', TDY: 'TDLY', TSI: 'TSIZ', TFT: 'TFLT'
  };
  const validId = (b, p, n) => {
    for (let i = 0; i < n; i++) {
      const c = b[p + i];
      if (!((c >= 0x41 && c <= 0x5a) || (c >= 0x30 && c <= 0x39))) return false;
    }
    return true;
  };

  function frameSize4(body, pos) {
    const s1 = ss(body, pos + 4), s2 = u32(body, pos + 4);
    if (s1 === s2) return s1;
    const hi = (body[pos + 4] | body[pos + 5] | body[pos + 6] | body[pos + 7]) & 0x80;
    if (hi) return s2;
    const ok = p => p === body.length || (p < body.length && body[p] === 0) || (p + 10 <= body.length && validId(body, p, 4));
    if (ok(pos + 10 + s1)) return s1;
    if (ok(pos + 10 + s2)) return s2;
    return s1;
  }

  function parseFrame(id, d, ver) {
    if (id === 'TXXX') {
      const enc = d[0];
      const t = findTerm(d, 1, d.length, enc);
      const desc = decodeOne(d, 1, t < 0 ? d.length : t, enc);
      const value = t < 0 ? '' : decodeList(d, t + termLen(enc), d.length, enc).join('; ');
      return { id, type: 'txxx', desc, value };
    }
    if (id[0] === 'T' && id !== 'TIPL' && id !== 'TMCL') {
      const enc = d[0];
      return { id, type: 'text', value: decodeList(d, 1, d.length, enc).join('; ') };
    }
    if (id === 'COMM' || id === 'USLT') {
      const enc = d[0];
      const lang = latin1(d, 1, 4).replace(/\0/g, '');
      const t = findTerm(d, 4, d.length, enc);
      const desc = decodeOne(d, 4, t < 0 ? d.length : t, enc);
      const value = t < 0 ? '' : decodeOne(d, t + termLen(enc), d.length, enc).replace(/\u0000+$/, '');
      return { id, type: 'comm', lang: lang || 'eng', desc, value };
    }
    if (id === 'APIC') {
      const enc = d[0];
      let p = 1, mime;
      if (ver === 2) {
        const fmt = latin1(d, 1, 4).toUpperCase();
        mime = fmt === 'PNG' ? 'image/png' : 'image/jpeg';
        p = 4;
      } else {
        const z = d.indexOf(0, 1);
        mime = latin1(d, 1, z < 0 ? 1 : z).toLowerCase();
        p = z + 1;
      }
      const picType = d[p];
      const t = findTerm(d, p + 1, d.length, enc);
      const desc = decodeOne(d, p + 1, t < 0 ? p + 1 : t, enc);
      const data = d.slice(t < 0 ? p + 1 : t + termLen(enc));
      if (!mime || mime === 'jpg') mime = 'image/jpeg';
      if (mime === 'png') mime = 'image/png';
      if (data[0] === 0x89 && data[1] === 0x50) mime = 'image/png';
      else if (data[0] === 0xff && data[1] === 0xd8) mime = 'image/jpeg';
      return { id, type: 'pic', mime, picType, desc, data };
    }
    if (id === 'WXXX') {
      const enc = d[0];
      const t = findTerm(d, 1, d.length, enc);
      const desc = decodeOne(d, 1, t < 0 ? d.length : t, enc);
      const url = t < 0 ? '' : latin1(d, t + termLen(enc), d.length).replace(/\0+$/, '');
      return { id, type: 'wxxx', desc, url };
    }
    if (id[0] === 'W') return { id, type: 'url', url: latin1(d, 0, d.length).replace(/\0+$/, '') };
    return { id: id === 'TIPL' ? 'IPLS' : id, type: 'raw', data: d.slice(), srcVer: ver };
  }

  function parseV2(buf) {
    if (!buf || buf.length < 10 || buf[0] !== 0x49 || buf[1] !== 0x44 || buf[2] !== 0x33) return null;
    const ver = buf[3], flags = buf[5];
    if (ver < 2 || ver > 4) return null;
    const size = ss(buf, 6);
    let body = buf.subarray(10, Math.min(buf.length, 10 + size));
    if (ver < 4 && (flags & 0x80)) body = deunsync(body);
    let pos = 0;
    if (ver === 3 && (flags & 0x40)) pos = 4 + u32(body, 0);
    if (ver === 4 && (flags & 0x40)) pos = ss(body, 0);
    const tagUnsync4 = ver === 4 && (flags & 0x80);
    const frames = [];
    while (pos < body.length) {
      if (ver === 2) {
        if (pos + 6 > body.length || body[pos] === 0 || !validId(body, pos, 3)) break;
        const id3 = latin1(body, pos, pos + 3);
        const fsz = (body[pos + 3] << 16) | (body[pos + 4] << 8) | body[pos + 5];
        const data = body.subarray(pos + 6, Math.min(body.length, pos + 6 + fsz));
        pos += 6 + fsz;
        const id = ID22[id3];
        if (!id || !data.length) continue;
        try { frames.push(parseFrame(id, data, 2)); } catch (e) { /* skip bad frame */ }
        continue;
      }
      if (pos + 10 > body.length || body[pos] === 0 || !validId(body, pos, 4)) break;
      const id = latin1(body, pos, pos + 4);
      const fsz = ver === 4 ? frameSize4(body, pos) : u32(body, pos + 4);
      const fl = (body[pos + 8] << 8) | body[pos + 9];
      let data = body.subarray(pos + 10, Math.min(body.length, pos + 10 + fsz));
      pos += 10 + fsz;
      if (!data.length) continue;
      if (ver === 3) {
        if (fl & 0x00c0) { frames.push({ id, type: 'raw', data: data.slice(), flags: fl, srcVer: 3 }); continue; }
        if (fl & 0x0020) data = data.subarray(1);
      } else {
        if (fl & 0x000c) continue; // compressed/encrypted v2.4: drop
        if (fl & 0x0040) data = data.subarray(1);
        if (fl & 0x0001) data = data.subarray(4);
        if ((fl & 0x0002) || tagUnsync4) data = deunsync(data);
      }
      try { frames.push(parseFrame(id, data, ver)); } catch (e) { /* skip */ }
    }
    const tag = { version: ver, frames };
    normalize(tag);
    return tag;
  }

  // Convert v2.4/v2.2-isms into v2.3 equivalents in memory
  function normalize(tag) {
    const f = tag.frames;
    const get = id => f.find(x => x.id === id);
    const tdrc = get('TDRC');
    if (tdrc) {
      if (!get('TYER')) {
        const m = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?/.exec(tdrc.value || '');
        if (m) {
          f.push({ id: 'TYER', type: 'text', value: m[1] });
          if (m[3] && !get('TDAT')) f.push({ id: 'TDAT', type: 'text', value: m[3] + m[2] });
        }
      }
      tag.frames = f.filter(x => x.id !== 'TDRC');
    }
    const tdor = get('TDOR');
    if (tdor) {
      if (!get('TORY')) { const m = /^(\d{4})/.exec(tdor.value || ''); if (m) tag.frames.push({ id: 'TORY', type: 'text', value: m[1] }); }
      tag.frames = tag.frames.filter(x => x.id !== 'TDOR');
    }
  }

  // ---------- ID3v1 ----------
  const GENRES = ['Blues', 'Classic Rock', 'Country', 'Dance', 'Disco', 'Funk', 'Grunge', 'Hip-Hop', 'Jazz', 'Metal', 'New Age', 'Oldies', 'Other', 'Pop', 'R&B', 'Rap', 'Reggae', 'Rock', 'Techno', 'Industrial', 'Alternative', 'Ska', 'Death Metal', 'Pranks', 'Soundtrack', 'Euro-Techno', 'Ambient', 'Trip-Hop', 'Vocal', 'Jazz+Funk', 'Fusion', 'Trance', 'Classical', 'Instrumental', 'Acid', 'House', 'Game', 'Sound Clip', 'Gospel', 'Noise', 'Alternative Rock', 'Bass', 'Soul', 'Punk', 'Space', 'Meditative', 'Instrumental Pop', 'Instrumental Rock', 'Ethnic', 'Gothic', 'Darkwave', 'Techno-Industrial', 'Electronic', 'Pop-Folk', 'Eurodance', 'Dream', 'Southern Rock', 'Comedy', 'Cult', 'Gangsta', 'Top 40', 'Christian Rap', 'Pop/Funk', 'Jungle', 'Native US', 'Cabaret', 'New Wave', 'Psychadelic', 'Rave', 'Showtunes', 'Trailer', 'Lo-Fi', 'Tribal', 'Acid Punk', 'Acid Jazz', 'Polka', 'Retro', 'Musical', 'Rock & Roll', 'Hard Rock', 'Folk', 'Folk-Rock', 'National Folk', 'Swing', 'Fast Fusion', 'Bebob', 'Latin', 'Revival', 'Celtic', 'Bluegrass', 'Avantgarde', 'Gothic Rock', 'Progressive Rock', 'Psychedelic Rock', 'Symphonic Rock', 'Slow Rock', 'Big Band', 'Chorus', 'Easy Listening', 'Acoustic', 'Humour', 'Speech', 'Chanson', 'Opera', 'Chamber Music', 'Sonata', 'Symphony', 'Booty Bass', 'Primus', 'Porn Groove', 'Satire', 'Slow Jam', 'Club', 'Tango', 'Samba', 'Folklore', 'Ballad', 'Power Ballad', 'Rhythmic Soul', 'Freestyle', 'Duet', 'Punk Rock', 'Drum Solo', 'A capella', 'Euro-House', 'Dance Hall', 'Goa', 'Drum & Bass', 'Club-House', 'Hardcore', 'Terror', 'Indie', 'BritPop', 'Negerpunk', 'Polsk Punk', 'Beat', 'Christian Gangsta Rap', 'Heavy Metal', 'Black Metal', 'Crossover', 'Contemporary Christian', 'Christian Rock', 'Merengue', 'Salsa', 'Thrash Metal', 'Anime', 'JPop', 'Synthpop', 'Abstract', 'Art Rock', 'Baroque', 'Bhangra', 'Big Beat', 'Breakbeat', 'Chillout', 'Downtempo', 'Dub', 'EBM', 'Eclectic', 'Electro', 'Electroclash', 'Emo', 'Experimental', 'Garage', 'Global', 'IDM', 'Illbient', 'Industro-Goth', 'Jam Band', 'Krautrock', 'Leftfield', 'Lounge', 'Math Rock', 'New Romantic', 'Nu-Breakz', 'Post-Punk', 'Post-Rock', 'Psytrance', 'Shoegaze', 'Space Rock', 'Trop Rock', 'World Music', 'Neoclassical', 'Audiobook', 'Audio Theatre', 'Neue Deutsche Welle', 'Podcast', 'Indie Rock', 'G-Funk', 'Dubstep', 'Garage Rock', 'Psybient'];

  function parseV1(b) {
    if (!b || b.length < 128 || b[0] !== 0x54 || b[1] !== 0x41 || b[2] !== 0x47) return null;
    const str = (s, e) => latin1(b, s, e).replace(/\0.*$/s, '').trim();
    const r = { title: str(3, 33), artist: str(33, 63), album: str(63, 93), year: str(93, 97) };
    if (b[125] === 0 && b[126] !== 0) { r.comment = str(97, 125); r.track = String(b[126]); }
    else r.comment = str(97, 127);
    r.genre = b[127] < GENRES.length ? GENRES[b[127]] : '';
    return r;
  }

  function buildV1(fields) {
    const b = new Uint8Array(128);
    b[0] = 0x54; b[1] = 0x41; b[2] = 0x47;
    const put = (s, off, len) => {
      s = (s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
      for (let i = 0; i < len && i < s.length; i++) { const c = s.charCodeAt(i); b[off + i] = c < 256 ? c : 0x3f; }
    };
    put(fields.title, 3, 30); put(fields.artist, 33, 30); put(fields.album, 63, 30);
    put((fields.year || '').slice(0, 4), 93, 4); put(fields.comment, 97, 28);
    const tn = parseInt(fields.track, 10);
    b[125] = 0; b[126] = tn > 0 && tn < 256 ? tn : 0;
    const gi = GENRES.findIndex(g => g.toLowerCase() === String(fields.genre || '').split(';')[0].trim().toLowerCase());
    b[127] = gi >= 0 ? gi : 255;
    return b;
  }

  // ---------- genre ----------
  function readGenre(v) {
    if (!v) return '';
    return v.replace(/\((\d+)\)/g, (m, n) => (GENRES[+n] ? GENRES[+n] + '\u0001' : ''))
      .replace(/^(\d+)$/, (m, n) => GENRES[+n] || m)
      .replace(/\u0001(?=.)/g, '; ').replace(/\u0001/g, '')
      .replace(/^\(RX\)$/, 'Remix').replace(/^\(CR\)$/, 'Cover').trim();
  }

  // ---------- field model ----------
  const PIC_TYPES = ['Other', 'File icon', 'Other file icon', 'Front cover', 'Back cover', 'Leaflet', 'Media (CD)', 'Lead artist', 'Artist', 'Conductor', 'Band', 'Composer', 'Lyricist', 'Recording location', 'During recording', 'During performance', 'Screen capture', 'Bright fish', 'Illustration', 'Band logo', 'Publisher logo'];

  const FIELDS = [
    { k: 'title', id: 'TIT2', label: 'Title', common: 1 },
    { k: 'artist', id: 'TPE1', label: 'Artist', common: 1 },
    { k: 'album', id: 'TALB', label: 'Album', common: 1 },
    { k: 'albumartist', id: 'TPE2', label: 'Album artist', common: 1 },
    { k: 'year', id: 'TYER', label: 'Year / date', common: 1, short: 1 },
    { k: 'track', id: 'TRCK', label: 'Track', common: 1, short: 1, hint: '3 or 3/12' },
    { k: 'disc', id: 'TPOS', label: 'Disc', common: 1, short: 1, hint: '1 or 1/2' },
    { k: 'genre', id: 'TCON', label: 'Genre', common: 1, short: 1 },
    { k: 'composer', id: 'TCOM', label: 'Composer', common: 1 },
    { k: 'comment', comm: 1, label: 'Comment', common: 1, multi: 1 },
    // less common
    { k: 'subtitle', id: 'TIT3', label: 'Subtitle / mix', group: 'more' },
    { k: 'remixer', id: 'TPE4', label: 'Remixer', group: 'more' },
    { k: 'grouping', id: 'TIT1', label: 'Grouping', group: 'more' },
    { k: 'label', id: 'TPUB', label: 'Label / publisher', group: 'more' },
    { k: 'catalog', txxx: 'CATALOGNUMBER', label: 'Catalogue number', group: 'more' },
    { k: 'barcode', txxx: 'BARCODE', label: 'Barcode', group: 'more' },
    { k: 'country', txxx: 'RELEASECOUNTRY', label: 'Release country', group: 'more', short: 1 },
    { k: 'releasetype', txxx: 'RELEASETYPE', label: 'Release type', group: 'more', short: 1 },
    { k: 'media', id: 'TMED', label: 'Media', group: 'more', short: 1 },
    { k: 'discsubtitle', id: 'TSST', label: 'Disc subtitle', group: 'more' },
    { k: 'compilation', id: 'TCMP', label: 'Compilation (1 = yes)', group: 'more', short: 1 },
    { k: 'origyear', id: 'TORY', label: 'Original year', group: 'more', short: 1 },
    { k: 'origalbum', id: 'TOAL', label: 'Original album', group: 'more' },
    { k: 'origartist', id: 'TOPE', label: 'Original artist', group: 'more' },
    { k: 'bpm', id: 'TBPM', label: 'BPM', group: 'more', short: 1 },
    { k: 'key', id: 'TKEY', label: 'Initial key', group: 'more', short: 1 },
    { k: 'mood', id: 'TMOO', label: 'Mood', group: 'more', short: 1 },
    { k: 'isrc', id: 'TSRC', label: 'ISRC', group: 'more', short: 1 },
    { k: 'language', id: 'TLAN', label: 'Language', group: 'more', short: 1 },
    { k: 'conductor', id: 'TPE3', label: 'Conductor', group: 'more' },
    { k: 'lyricist', id: 'TEXT', label: 'Lyricist', group: 'more' },
    { k: 'copyright', id: 'TCOP', label: 'Copyright', group: 'more' },
    { k: 'encodedby', id: 'TENC', label: 'Encoded by', group: 'more' },
    { k: 'encoder', id: 'TSSE', label: 'Encoder settings', group: 'more' },
    { k: 'sortartist', id: 'TSOP', label: 'Sort artist', group: 'more' },
    { k: 'sortalbumartist', id: 'TSO2', label: 'Sort album artist', group: 'more' },
    { k: 'sortalbum', id: 'TSOA', label: 'Sort album', group: 'more' },
    { k: 'sorttitle', id: 'TSOT', label: 'Sort title', group: 'more' },
    { k: 'url', wxxx: 1, label: 'URL', group: 'more' },
    { k: 'lyrics', uslt: 1, label: 'Lyrics', group: 'more', multi: 1 },
    // archive flags
    { k: 'status', txxx: 'ARCHIVE_STATUS', label: 'Archive status', group: 'flag' },
    { k: 'note', txxx: 'ARCHIVE_NOTE', label: 'Archive note', group: 'flag', multi: 1 },
    // ids
    { k: 'mb_albumid', txxx: 'MusicBrainz Album Id', label: 'MusicBrainz release ID', group: 'ids' },
    { k: 'mb_releasegroupid', txxx: 'MusicBrainz Release Group Id', label: 'MusicBrainz release group ID', group: 'ids' },
    { k: 'mb_trackid', txxx: 'MusicBrainz Release Track Id', label: 'MusicBrainz track ID', group: 'ids' },
    { k: 'mb_recordingid', ufid: 'http://musicbrainz.org', label: 'MusicBrainz recording ID', group: 'ids' },
    { k: 'mb_artistid', txxx: 'MusicBrainz Artist Id', label: 'MusicBrainz artist ID', group: 'ids' },
    { k: 'mb_albumartistid', txxx: 'MusicBrainz Album Artist Id', label: 'MusicBrainz album artist ID', group: 'ids' },
    { k: 'discogs_release', txxx: 'DISCOGS_RELEASE_ID', label: 'Discogs release ID', group: 'ids' }
  ];
  const FIELD = {};
  FIELDS.forEach(f => (FIELD[f.k] = f));
  const KNOWN_TXXX = new Set(FIELDS.filter(f => f.txxx).map(f => f.txxx.toLowerCase()));
  const HANDLED_TEXT = new Set(FIELDS.filter(f => f.id).map(f => f.id).concat(['TDAT']));

  const eq = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

  function getText(tag, id) { const f = tag.frames.find(x => x.id === id && x.type === 'text'); return f ? f.value : ''; }
  function setText(tag, id, v) {
    tag.frames = tag.frames.filter(x => x.id !== id);
    if (v !== '' && v != null) tag.frames.push({ id, type: 'text', value: String(v) });
  }
  function getTXXX(tag, desc) { const f = tag.frames.find(x => x.type === 'txxx' && eq(x.desc, desc)); return f ? f.value : ''; }
  function setTXXX(tag, desc, v) {
    tag.frames = tag.frames.filter(x => !(x.type === 'txxx' && eq(x.desc, desc)));
    if (v !== '' && v != null) tag.frames.push({ id: 'TXXX', type: 'txxx', desc, value: String(v) });
  }
  function mainComm(tag, id) {
    const c = tag.frames.filter(x => x.id === id && x.type === 'comm');
    return c.find(x => !x.desc && x.lang === 'eng') || c.find(x => !x.desc) || (id === 'USLT' ? c[0] : null) || null;
  }
  function getComm(tag, id) { const f = mainComm(tag, id); return f ? f.value : ''; }
  function setComm(tag, id, v) {
    const f = mainComm(tag, id);
    if (f) tag.frames = tag.frames.filter(x => x !== f);
    if (v !== '' && v != null) tag.frames.push({ id, type: 'comm', lang: (f && f.lang) || 'eng', desc: f ? f.desc : '', value: String(v) });
  }
  function getUFID(tag, owner) {
    const f = tag.frames.find(x => x.id === 'UFID' && x.type === 'raw');
    if (!f) return '';
    const z = f.data.indexOf(0);
    if (z < 0 || latin1(f.data, 0, z) !== owner) return '';
    return latin1(f.data, z + 1, f.data.length);
  }
  function setUFID(tag, owner, v) {
    tag.frames = tag.frames.filter(x => {
      if (x.id !== 'UFID' || x.type !== 'raw') return true;
      const z = x.data.indexOf(0);
      return !(z >= 0 && latin1(x.data, 0, z) === owner);
    });
    if (v) {
      const s = owner + '\0' + v;
      const d = new Uint8Array(s.length);
      for (let i = 0; i < s.length; i++) d[i] = s.charCodeAt(i) & 0xff;
      tag.frames.push({ id: 'UFID', type: 'raw', data: d, srcVer: 3 });
    }
  }

  function getField(tag, k) {
    const d = FIELD[k];
    if (!d || !tag) return '';
    if (k === 'year') {
      const y = getText(tag, 'TYER');
      const dt = getText(tag, 'TDAT');
      if (y && /^\d{4}$/.test(dt) && dt !== '0000') return `${y}-${dt.slice(2, 4)}-${dt.slice(0, 2)}`;
      return y;
    }
    if (k === 'genre') return readGenre(getText(tag, 'TCON'));
    if (d.id) return getText(tag, d.id);
    if (d.txxx) return getTXXX(tag, d.txxx);
    if (d.comm) return getComm(tag, 'COMM');
    if (d.uslt) return getComm(tag, 'USLT');
    if (d.ufid) return getUFID(tag, d.ufid);
    if (d.wxxx) { const f = tag.frames.find(x => x.type === 'wxxx'); return f ? f.url : ''; }
    return '';
  }

  function setField(tag, k, v) {
    const d = FIELD[k];
    if (!d) return;
    v = v == null ? '' : String(v);
    if (k === 'year') {
      setText(tag, 'TYER', ''); setText(tag, 'TDAT', ''); setText(tag, 'TIME', '');
      const m = /^\s*(\d{4})(?:[-./](\d{1,2})(?:[-./](\d{1,2}))?)?/.exec(v);
      if (m) {
        setText(tag, 'TYER', m[1]);
        if (m[3]) setText(tag, 'TDAT', m[3].padStart(2, '0') + m[2].padStart(2, '0'));
      } else if (v.trim()) setText(tag, 'TYER', v.trim());
      return;
    }
    if (d.id) return setText(tag, d.id, v);
    if (d.txxx) return setTXXX(tag, d.txxx, v);
    if (d.comm) return setComm(tag, 'COMM', v);
    if (d.uslt) return setComm(tag, 'USLT', v);
    if (d.ufid) return setUFID(tag, d.ufid, v.trim());
    if (d.wxxx) {
      tag.frames = tag.frames.filter(x => x.type !== 'wxxx');
      if (v) tag.frames.push({ id: 'WXXX', type: 'wxxx', desc: '', url: v });
    }
  }

  function toFields(tag) {
    const o = {};
    for (const f of FIELDS) o[f.k] = tag ? getField(tag, f.k) : '';
    return o;
  }

  // custom TXXX frames not covered by FIELDS
  function customTXXX(tag) {
    return tag ? tag.frames.filter(x => x.type === 'txxx' && !KNOWN_TXXX.has((x.desc || '').toLowerCase())).map(x => ({ desc: x.desc, value: x.value })) : [];
  }
  function otherFrames(tag) {
    if (!tag) return [];
    return tag.frames.filter(x => {
      if (x.type === 'txxx' || x.type === 'pic' || x.type === 'wxxx') return false;
      if (x.type === 'text' && HANDLED_TEXT.has(x.id)) return false;
      if (x.type === 'comm' && x === mainComm(tag, x.id)) return false;
      if (x.id === 'UFID') return false;
      return true;
    }).map(x => ({ id: x.id, summary: x.type === 'text' ? x.value : x.type === 'comm' ? `[${x.desc}] ${x.value.slice(0, 80)}` : x.type === 'url' ? x.url : `${x.data ? x.data.length : 0} bytes` }));
  }

  function pictures(tag) { return tag ? tag.frames.filter(x => x.type === 'pic') : []; }
  function frontPicture(tag) { const p = pictures(tag); return p.find(x => x.picType === 3) || p[0] || null; }
  function setPicture(tag, pic) { // pic: {mime, data, picType=3, desc=''}
    const t = pic.picType == null ? 3 : pic.picType;
    tag.frames = tag.frames.filter(x => !(x.type === 'pic' && x.picType === t));
    tag.frames.push({ id: 'APIC', type: 'pic', mime: pic.mime || 'image/jpeg', picType: t, desc: pic.desc || '', data: pic.data });
  }
  function removePictures(tag, picType) {
    tag.frames = tag.frames.filter(x => !(x.type === 'pic' && (picType == null || x.picType === picType)));
  }

  function emptyTag() { return { version: 3, frames: [] }; }

  // ---------- writer (ID3v2.3) ----------
  function isLatin1(s) { for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 255) return false; return true; }
  function encBytes(s, enc) {
    if (enc === 0) { const b = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i); return b; }
    const b = new Uint8Array(2 + s.length * 2);
    b[0] = 0xff; b[1] = 0xfe;
    for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); b[2 + i * 2] = c & 0xff; b[3 + i * 2] = c >> 8; }
    return b;
  }
  function concat(parts) {
    let n = 0; for (const p of parts) n += p.length;
    const out = new Uint8Array(n); let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  }
  const B = (...a) => new Uint8Array(a);

  function frameData(f) {
    switch (f.type) {
      case 'text': {
        if (!f.value) return null;
        const enc = isLatin1(f.value) ? 0 : 1;
        return concat([B(enc), encBytes(f.value, enc)]);
      }
      case 'txxx': {
        const enc = isLatin1(f.desc + f.value) ? 0 : 1;
        return concat([B(enc), encBytes(f.desc || '', enc), enc ? B(0, 0) : B(0), encBytes(f.value || '', enc)]);
      }
      case 'comm': {
        if (!f.value) return null;
        const enc = isLatin1((f.desc || '') + f.value) ? 0 : 1;
        const lang = ((f.lang || 'eng') + '   ').slice(0, 3);
        return concat([B(enc), encBytes(lang, 0), encBytes(f.desc || '', enc), enc ? B(0, 0) : B(0), encBytes(f.value, enc)]);
      }
      case 'pic': {
        const enc = isLatin1(f.desc || '') ? 0 : 1;
        return concat([B(enc), encBytes(f.mime || 'image/jpeg', 0), B(0), B(f.picType & 0xff), encBytes(f.desc || '', enc), enc ? B(0, 0) : B(0), f.data]);
      }
      case 'wxxx': {
        if (!f.url) return null;
        const enc = isLatin1(f.desc || '') ? 0 : 1;
        return concat([B(enc), encBytes(f.desc || '', enc), enc ? B(0, 0) : B(0), encBytes(f.url.replace(/[^\x00-\xff]/g, '?'), 0)]);
      }
      case 'url': return f.url ? encBytes(f.url.replace(/[^\x00-\xff]/g, '?'), 0) : null;
      case 'raw': return f.data;
    }
    return null;
  }

  const MAX_INPLACE_SLACK = 64 * 1024;
  // opts: { targetSize: existing tag size in file (bytes), padding: default padding }
  function build(tag, opts) {
    opts = opts || {};
    const padding = opts.padding == null ? 2048 : opts.padding;
    const parts = [];
    // write pictures last so text frames are at the start of the file
    const ordered = tag.frames.filter(f => f.type !== 'pic').concat(tag.frames.filter(f => f.type === 'pic'));
    for (const f of ordered) {
      if (f.id === 'TDRC' || f.id === 'TDOR') continue;
      const d = frameData(f);
      if (!d || !d.length) continue;
      const h = new Uint8Array(10);
      for (let i = 0; i < 4; i++) h[i] = f.id.charCodeAt(i);
      const n = d.length;
      h[4] = (n >>> 24) & 0xff; h[5] = (n >>> 16) & 0xff; h[6] = (n >>> 8) & 0xff; h[7] = n & 0xff;
      if (f.type === 'raw' && f.flags && f.srcVer === 3) { h[8] = (f.flags >> 8) & 0xff; h[9] = f.flags & 0xff; }
      parts.push(h, d);
    }
    const body = concat(parts);
    if (!body.length && !opts.keepEmpty) return new Uint8Array(0);
    let total = 10 + body.length;
    let pad = padding;
    const t = opts.targetSize || 0;
    if (t >= total && t - total <= Math.max(MAX_INPLACE_SLACK, padding)) pad = t - total;
    total += pad;
    const out = new Uint8Array(total);
    out[0] = 0x49; out[1] = 0x44; out[2] = 0x33; out[3] = 3; out[4] = 0; out[5] = 0;
    const sz = total - 10;
    out[6] = (sz >> 21) & 0x7f; out[7] = (sz >> 14) & 0x7f; out[8] = (sz >> 7) & 0x7f; out[9] = sz & 0x7f;
    out.set(body, 10);
    return out;
  }

  function fromV1(v1) {
    const t = emptyTag();
    if (!v1) return t;
    const map = { title: 'title', artist: 'artist', album: 'album', year: 'year', comment: 'comment', track: 'track', genre: 'genre' };
    for (const k in map) if (v1[k]) setField(t, map[k], v1[k]);
    return t;
  }

  function clone(tag) {
    return { version: tag.version, frames: tag.frames.map(f => Object.assign({}, f)) };
  }

  const API = {
    parseV2, parseV1, buildV1, build, fromV1, emptyTag, clone, normalize,
    getField, setField, toFields, customTXXX, setTXXX, getTXXX, otherFrames,
    pictures, frontPicture, setPicture, removePictures,
    FIELDS, FIELD, GENRES, PIC_TYPES, readGenre
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
  else G.ID3 = API;
})(typeof window !== 'undefined' ? window : globalThis);
