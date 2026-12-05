"""Text of an old Word (.doc) file: reads the compound file, then the piece table.
Usage: python3 -I doctext.py in.doc [out.txt]   (no out.txt: the text on stdout)
Cells end with a tab, rows with a newline; field codes are dropped, their results kept;
pictures are shown as [图].
"""
import struct
import sys


def cfb_streams(data):
    if data[:8] != bytes.fromhex('d0cf11e0a1b11ae1'):
        raise SystemExit('not a compound file')
    ss = 1 << struct.unpack_from('<H', data, 0x1E)[0]
    mss = 1 << struct.unpack_from('<H', data, 0x20)[0]
    dir_start = struct.unpack_from('<I', data, 0x30)[0]
    cutoff = struct.unpack_from('<I', data, 0x38)[0]
    minifat_start = struct.unpack_from('<I', data, 0x3C)[0]
    difat_start, n_difat = struct.unpack_from('<II', data, 0x44)
    sector = lambda n: data[(n + 1) * ss:(n + 2) * ss]
    difat = list(struct.unpack_from('<109I', data, 0x4C))
    s = difat_start
    for _ in range(n_difat):
        if s >= 0xFFFFFFFA:
            break
        vals = struct.unpack('<%dI' % (ss // 4), sector(s))
        difat += vals[:-1]
        s = vals[-1]
    fat = []
    for f in difat:
        if f >= 0xFFFFFFFA:
            continue
        fat += struct.unpack('<%dI' % (ss // 4), sector(f))

    def chain(start):
        out, n, seen = [], start, set()
        while n < 0xFFFFFFFA and n not in seen:
            seen.add(n)
            out.append(n)
            n = fat[n]
        return out

    def read(start, size):
        return b''.join(sector(n) for n in chain(start))[:size]

    d = read(dir_start, 1 << 40)
    entries = []
    for i in range(0, len(d), 128):
        e = d[i:i + 128]
        if len(e) < 128:
            break
        nl = struct.unpack_from('<H', e, 64)[0]
        name = e[:max(0, nl - 2)].decode('utf-16le', 'replace')
        typ = e[66]
        start = struct.unpack_from('<I', e, 116)[0]
        size = struct.unpack_from('<Q', e, 120)[0]
        if ss == 512:
            size &= 0xFFFFFFFF
        entries.append((name, typ, start, size))
    root = entries[0]
    mini = read(root[2], root[3])
    minifat = []
    for n in chain(minifat_start) if minifat_start < 0xFFFFFFFA else []:
        minifat += struct.unpack('<%dI' % (ss // 4), sector(n))

    def read_mini(start, size):
        out, n, seen = [], start, set()
        while n < 0xFFFFFFFA and n not in seen and n < len(minifat):
            seen.add(n)
            out.append(mini[n * mss:(n + 1) * mss])
            n = minifat[n]
        return b''.join(out)[:size]

    streams = {}
    for name, typ, start, size in entries:
        if typ == 2:
            streams[name] = read_mini(start, size) if size < cutoff else read(start, size)
    return streams


def doc_text(path):
    st = cfb_streams(open(path, 'rb').read())
    wd = st['WordDocument']
    if struct.unpack_from('<H', wd, 0)[0] != 0xA5EC:
        raise SystemExit('not a Word document')
    flags = struct.unpack_from('<H', wd, 0x0A)[0]
    table = st['1Table' if flags & 0x0200 else '0Table']
    fc_clx, lcb_clx = struct.unpack_from('<II', wd, 0x01A2)
    clx = table[fc_clx:fc_clx + lcb_clx]
    i = 0
    while i < len(clx) and clx[i] == 1:
        i += 3 + struct.unpack_from('<H', clx, i + 1)[0]
    if clx[i] != 2:
        raise SystemExit('no piece table')
    lcb = struct.unpack_from('<I', clx, i + 1)[0]
    plc = clx[i + 5:i + 5 + lcb]
    n = (lcb - 4) // 12
    cps = struct.unpack_from('<%dI' % (n + 1), plc, 0)
    parts = []
    for k in range(n):
        fc = struct.unpack_from('<I', plc, 4 * (n + 1) + 8 * k + 2)[0]
        count = cps[k + 1] - cps[k]
        if fc & 0x40000000:
            off = (fc & ~0x40000000) // 2
            parts.append(wd[off:off + count].decode('cp1252', 'replace'))
        else:
            parts.append(wd[fc:fc + 2 * count].decode('utf-16le', 'replace'))
    return ''.join(parts)


def clean(t):
    out, depth, in_code = [], 0, []
    for ch in t:
        if ch == '\x13':
            in_code.append(True)
            continue
        if ch == '\x14':
            if in_code:
                in_code[-1] = False
            continue
        if ch == '\x15':
            if in_code:
                in_code.pop()
            continue
        if in_code and in_code[-1]:
            continue
        if ch == '\r':
            out.append('\n')
        elif ch == '\x07':
            out.append('\t')
        elif ch in '\x0b':
            out.append('\n')
        elif ch == '\x0c':
            out.append('\n[分页]\n')
        elif ch in '\x01\x08':
            out.append('[图]')
        elif ch < ' ' and ch not in '\t\n':
            continue
        else:
            out.append(ch)
    s = ''.join(out)
    # a row ends with two cell marks: tab tab -> newline
    s = s.replace('\t\t', '\t\n')
    return s


if __name__ == '__main__':
    text = clean(doc_text(sys.argv[1]))
    if len(sys.argv) > 2:
        open(sys.argv[2], 'w', encoding='utf-8').write(text)
    else:
        sys.stdout.write(text)
