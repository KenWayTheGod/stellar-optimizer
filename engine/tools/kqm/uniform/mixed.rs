//! Coupled (total, five-star) search. Only bounds use the fifth-roll crit grid.
use super::*;

fn evaluate(score: Score) -> Value {
    let mut deficit = 0.;
    let total = score(buffer(), &mut deficit);
    Value { total, deficit }
}

// The JS pre-warm cutoff needs the frontier even for roots it discards.
#[no_mangle]
pub unsafe extern "C" fn mixed_frontier(
    score: Score,
    col: usize,
    roll: f64,
    max5: i32,
    max4: i32,
    hi: f64,
    lo: f64,
) -> usize {
    let stat = buffer().add(col);
    let base = *stat;
    let ok = |five: i32, four: i32| {
        *stat = base + (five as f64 * hi + four as f64 * lo) * roll;
        evaluate(score).deficit <= 1e-9
    };
    if !ok(max5, max4) {
        return 0;
    }
    let out = &mut (&mut *(&raw mut INPUT))[2 * RECORD..];
    let mut n = 0;
    let mut prev = max4 + 1;
    for five in 0..=max5 {
        if !ok(five, max4) {
            continue;
        }
        let (mut l, mut h) = (0, max4.min(prev));
        while l < h {
            let mid = (l + h) / 2;
            if ok(five, mid) {
                h = mid;
            } else {
                l = mid + 1;
            }
        }
        if l < prev {
            out[2 * n] = five as f64;
            out[2 * n + 1] = (five + l) as f64;
            n += 1;
            prev = l;
            if l == 0 {
                break;
            }
        }
    }
    n
}

#[derive(Clone, Copy, Default)]
struct Coupled {
    total: Bounds,
    five: Bounds,
}

struct Mixed<'a> {
    // First record supplies the five-star packer, total constraints and common scorer.
    search: Search,
    four: Packer,
    five_limits: Limits,
    rolls4: i32,
    crit4: i32,
    groups4: [Group; N],
    max4: Counts,
    scale5: f64,
    scale4: f64,
    er: usize,
    frontier: &'a [f64],
    inner: bool,
    mono: bool,
    concave: bool,
    max_cr: i32,
    max_cd: i32,
    current4: Counts,
    best4: Counts,
}

impl Mixed<'_> {
    fn intersect_er(&self, b: &mut Coupled) -> bool {
        if self.frontier.is_empty() {
            return true;
        }
        let i = self.er;
        let (r, f) = (&mut b.total, &mut b.five);
        let (mut lr, mut hr, mut lf, mut hf) = (i32::MAX, -1, i32::MAX, -1);
        for pair in self.frontier.chunks_exact(2) {
            let five = pair[0] as i32;
            let total = pair[1] as i32;
            if five >= f.lo[i] && five <= f.hi[i] && total >= r.lo[i] && total <= r.hi[i] {
                lr = lr.min(total);
                hr = hr.max(total);
                lf = lf.min(five);
                hf = hf.max(five);
            }
        }
        r.lo[i] = lr;
        r.hi[i] = hr;
        f.lo[i] = lf;
        f.hi[i] = hf;
        lr <= hr
    }

    fn tighten(&self, b: &mut Coupled) -> bool {
        if !self.intersect_er(b) {
            return false;
        }
        let g = self.search.g;
        let (r, f) = (&mut b.total, &mut b.five);
        // Match tightenCoupledBox's pass count and change flags to preserve split order.
        for _ in 0..2 {
            if !self.search.limits.tighten(g, r) {
                return false;
            }
            let mut changed = false;
            for i in 0..g {
                let lo = f.lo[i].max(r.lo[i] - self.max4[i]);
                let hi = f.hi[i].min(r.hi[i]);
                if lo > hi {
                    return false;
                }
                changed |= lo != f.lo[i] || hi != f.hi[i];
                f.lo[i] = lo;
                f.hi[i] = hi;
            }
            if !self.five_limits.tighten(g, f) {
                return false;
            }
            let (mut low, mut high) = (0, 0);
            for i in 0..g {
                let lo = r.lo[i].max(f.lo[i]);
                let hi = r.hi[i].min(f.hi[i] + self.max4[i]);
                if lo > hi {
                    return false;
                }
                changed |= lo != r.lo[i] || hi != r.hi[i];
                r.lo[i] = lo;
                r.hi[i] = hi;
                let l4 = 0.max(lo - f.hi[i]);
                let h4 = self.max4[i].min(hi - f.lo[i]);
                if l4 > h4 {
                    return false;
                }
                low += l4;
                high += h4;
            }
            if low > self.rolls4 || high < self.rolls4 - self.crit4 {
                return false;
            }
            if !changed {
                break;
            }
        }
        self.intersect_er(b)
    }

    fn set(&self, k: usize, five: i32, four: i32) {
        let stat = &self.four.stats[k];
        if stat.col >= 0 {
            let eff = five as f64 * self.scale5 + four as f64 * self.scale4;
            unsafe {
                *buffer().add(stat.col as usize) = stat.base + eff * stat.step;
            }
        }
    }

    fn assign(&mut self, k: usize, five: i32, four: i32) {
        self.search.current[k] = five;
        self.current4[k] = four;
        self.set(k, five, four);
    }

    fn crit_bound(&mut self, budget: i32, min_cr: i32, max_cr: i32) -> bool {
        if !self.mono {
            for cr in min_cr..=max_cr.min(budget) {
                let s = self.search.pair(cr, self.max_cd.min(budget - cr));
                if s.can_beat(self.search.incumbent) {
                    return true;
                }
            }
            return false;
        }
        self.search.crit_bound(
            budget.min(max_cr + self.max_cd),
            min_cr,
            max_cr,
            self.max_cd,
            self.concave,
        )
    }

    fn can_beat(&mut self, b: &Coupled, remaining: i32, remaining5: i32) -> bool {
        let mut remaining4 = self.rolls4;
        for i in 0..self.search.g {
            let grp = self.search.groups[i];
            remaining4 -= 0.max(b.total.lo[i] - b.five.hi[i]);
            self.set(grp.pct, b.five.hi[i], b.total.hi[i] - b.five.hi[i]);
            if grp.flat >= 0 {
                let stat = &self.four.stats[grp.flat as usize];
                if stat.col >= 0 {
                    unsafe {
                        *buffer().add(stat.col as usize) = stat.base;
                    }
                }
            }
        }
        if !self.inner {
            return evaluate(self.search.score).can_beat(self.search.incumbent);
        }
        let c5 = remaining.min(remaining5).min(self.five_limits.max_crit);
        let c4 = (remaining - c5).min(remaining4).min(self.crit4);
        c5 >= 0 && c4 >= 0 && self.crit_bound(5 * c5 + 4 * c4, 0, self.max_cr)
    }

    fn consider(&mut self, hint: i32) {
        let s = evaluate(self.search.score);
        if s.better(self.search.incumbent) {
            self.search.incumbent = s;
            self.search.best = self.search.current;
            self.best4 = self.current4;
            self.search.found = true;
            self.search.hint = hint;
        }
    }

    fn leaf(&mut self, c5: i32, c4: i32) {
        let s = &mut self.search;
        if !self.inner {
            if s.packer.fits(&s.current) && self.four.fits(&self.current4) {
                self.consider(-1);
            }
            return;
        }
        let (cr, cd) = (s.cr, s.cd);
        let mut five = s.packer.crit_splits(&mut s.current, cr, cd, c5);
        if five == 0 {
            return;
        }
        let four = self.four.crit_splits(&mut self.current4, cr, cd, c4);
        if four == 0 {
            return;
        }
        if five.count_ones() * four.count_ones() > 2 {
            let lo = 5 * five.trailing_zeros() + 4 * four.trailing_zeros();
            let hi = 5 * (31 - five.leading_zeros()) + 4 * (31 - four.leading_zeros());
            if !self.crit_bound(5 * c5 + 4 * c4, lo as i32, hi as i32) {
                return;
            }
        }
        // Ascending rarity-local splits preserve the first winning layout on ties.
        while five != 0 {
            let a = five.trailing_zeros() as i32;
            five &= five - 1;
            let mut rest = four;
            while rest != 0 {
                let b = rest.trailing_zeros() as i32;
                rest &= rest - 1;
                self.assign(cr, a, b);
                self.assign(cd, c5 - a, c4 - b);
                self.consider(5 * a + 4 * b);
            }
        }
    }

    fn expand(&mut self, i: usize, b: &Coupled, c5: i32, c4: i32) {
        if i == self.search.g {
            return self.leaf(c5, c4);
        }
        let g = self.search.groups[i];
        let t5 = b.five.lo[i];
        let t4 = b.total.lo[i] - t5;
        let lo5 = 0.max(t5 - self.search.packer.stats[g.pct].max);
        let lo4 = 0.max(t4 - self.four.stats[g.pct].max);
        let upper = |t: i32, grp: Group| grp.max_flat.min(if grp.covers { t / 2 } else { t });
        for f5 in lo5..=upper(t5, g) {
            for f4 in lo4..=upper(t4, self.groups4[i]) {
                self.assign(g.pct, t5 - f5, t4 - f4);
                if g.flat >= 0 {
                    self.assign(g.flat as usize, f5, f4);
                }
                self.expand(i + 1, b, c5, c4);
            }
        }
    }

    fn branch(&mut self, mut b: Coupled) {
        // At most 45 rolls, hence at most six halvings per coordinate. Keep DFS
        // within the single Wasm page independently of compiler recursion frames.
        let mut pending = [Coupled::default(); 12 * N];
        let mut depth = 0;
        loop {
            if self.tighten(&mut b) {
                let mut remaining = self.search.limits.remaining;
                let mut remaining5 = self.five_limits.remaining;
                let (mut weight, mut split, mut is_five) = (0, 0, false);
                for i in 0..self.search.g {
                    remaining -= b.total.lo[i];
                    remaining5 -= b.five.lo[i];
                    let w = 4 * (b.total.hi[i] - b.total.lo[i]);
                    if w > weight {
                        (weight, split, is_five) = (w, i, false);
                    }
                    let w = b.five.hi[i] - b.five.lo[i];
                    if w > weight {
                        (weight, split, is_five) = (w, i, true);
                    }
                }
                if weight == 0 {
                    let remaining4 = remaining - remaining5;
                    if (0..=self.search.limits.max_crit).contains(&remaining)
                        && (0..=self.five_limits.max_crit).contains(&remaining5)
                        && (0..=self.crit4).contains(&remaining4)
                    {
                        self.expand(0, &b, remaining5, remaining4);
                    }
                } else if self.can_beat(&b, remaining, remaining5) {
                    pending[depth] = b;
                    if is_five {
                        let mid = (b.five.lo[split] + b.five.hi[split]) / 2;
                        pending[depth].five.hi[split] = mid;
                        b.five.lo[split] = mid + 1;
                    } else {
                        let mid = (b.total.lo[split] + b.total.hi[split]) / 2;
                        pending[depth].total.lo[split] = mid + 1;
                        b.total.hi[split] = mid;
                    }
                    depth += 1;
                    continue;
                }
            }
            if depth == 0 {
                return;
            }
            depth -= 1;
            b = pending[depth];
        }
    }
}

#[no_mangle]
pub unsafe extern "C" fn mixed(score: Score) -> bool {
    let (a, rest) = (&mut *(&raw mut INPUT)).split_at_mut(RECORD);
    let (d, pairs) = rest.split_at_mut(RECORD);
    let (search, total) = read_search(a, score);
    let mut five = Bounds::default();
    let mut groups4 = [Group::default(); N];
    let mut max4 = [0; N];
    for i in 0..search.g {
        let j = 97 + 6 * i;
        groups4[i] = Group {
            max_flat: d[j + 2] as i32,
            covers: d[j + 3] != 0.,
            ..search.groups[i]
        };
        five.hi[i] = d[j + 5] as i32;
        max4[i] = d[j + 4] as i32;
    }
    let mut m = Mixed {
        search,
        groups4,
        max4,
        four: read_packer(d),
        five_limits: read_limits(d),
        rolls4: a[228] as i32,
        crit4: a[229] as i32,
        scale5: a[230],
        scale4: a[231],
        er: a[232] as usize,
        frontier: &pairs[..2 * a[233] as usize],
        inner: a[234] != 0.,
        mono: a[235] != 0.,
        concave: a[236] != 0.,
        max_cr: a[237] as i32,
        max_cd: a[238] as i32,
        current4: [0; N],
        best4: [0; N],
    };
    m.branch(Coupled { total, five });
    if m.search.found {
        for i in 0..m.search.packer.m {
            a[217 + i] = m.search.best[i] as f64;
            d[217 + i] = m.best4[i] as f64;
        }
    }
    m.search.found
}
