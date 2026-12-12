// Same layout and probe order as the Rust screen, using the generated JS objective.
export function packedJS(fast) {
  const buf = new Float64Array(307)
  const seen = new Int32Array(50)
  const used = new Int32Array(5),
    order = new Int32Array(20),
    ups = new Int32Array(5)
  const remaining = new Int32Array(5),
    upgrades = new Int32Array(50)
  function screen() {
    used.fill(0)
    upgrades.fill(0)
    for (let i = 0; i < 5; i++) {
      remaining[i] = buf[277 + 6 * i]
      ups[i] = buf[279 + 6 * i]
    }
    for (let line = 1; line >= 0; line--) {
      for (;;) {
        let bi = -1,
          bj = -1,
          len = 0,
          total = 0,
          loss = 0
        for (let i = 0; i < 5; i++) {
          const spec = 277 + i * 6,
            scale = buf[spec + 3],
            lines = buf[spec + 1]
          if (line ? used[i] === lines : ups[i] === 0) continue
          let mask = remaining[i],
            k = 0
          while (line ? mask : k < used[i]) {
            const j = line ? 31 - Math.clz32(mask & -mask) : order[4 * i + k++]
            mask &= mask - 1
            let key = j * 2 + Number(scale !== 1)
            if (line) {
              const others = lines < 4 ? remaining[i] ^ (1 << j) : 0
              key |=
                (others << 16) |
                ((buf[spec + 4] - used[i]) << 12) |
                (lines << 8) |
                (buf[spec + 5] << 5)
            }
            let l = 0
            while (l < len && seen[l] !== key) l++
            if (l < len) continue
            seen[len++] = key
            const c = buf[257 + j],
              delta = scale * buf[267 + j]
            buf[c] += delta
            const a = fast(buf)
            buf[c] -= delta
            if (
              bi === -1 ||
              a.deficit < loss - 1e-9 ||
              (a.deficit <= loss + 1e-9 &&
                a.total > total + Math.abs(total) * 1e-12)
            ) {
              bi = i
              bj = j
              total = a.total
              loss = a.deficit
            }
          }
        }
        if (bi < 0) break
        const scale = buf[280 + bi * 6],
          index = bi * 10 + bj
        let before = 0
        if (line) {
          remaining[bi] ^= 1 << bj
          order[bi * 4 + used[bi]++] = bj
        } else {
          ups[bi]--
          before = ++upgrades[index] * scale
        }
        buf[buf[257 + bj]] +=
          ((1 + upgrades[index]) * scale - before) * buf[267 + bj]
      }
    }
    const result = fast(buf)
    buf[256] = result.deficit
    return result.total
  }
  return { buf, screen }
}
