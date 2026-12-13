//! KQMS has independent distributed-roll caps, with no tier line or upgrade packing.
use super::{
    buffer, Bounds, Counts, Crit, Group, Limits, Packer, Score, Search, Stat, Value, INPUT, N,
};

// All slots are f64 to share a single view with wasmKqms.ts.
#[repr(C)]
struct Record {
    caps: [f64; N],
    steps: [f64; N],
    pct: [f64; N],
    flat: [f64; N],
    best: [f64; N],
    groups: f64,
    cr: f64,
    cd: f64,
    er: f64,
    total: f64,
    deficit: f64,
    inner: f64,
    budget: f64,
    cr_mono: f64,
    concave: f64,
    branch: f64,
    fix_er: f64,
    cutoff: f64,
    active: f64,
    keys: [f64; N],
    counts: [f64; N],
    stats: [f64; N],
    warm_total: f64,
    warm_deficit: f64,
    remaining: f64,
}

const _: () = assert!(core::mem::size_of::<Record>() == 97 * 8);

struct Kqms {
    s: Search,
    inner: bool,
    cr_mono: bool,
    concave: bool,
}

impl Kqms {
    fn value(&self) -> Value {
        let mut deficit = 0.;
        let total = (self.s.score)(buffer(), &mut deficit);
        Value { total, deficit }
    }

    fn add(&mut self, k: usize, delta: i32) {
        self.s.current[k] += delta;
        self.s.set(k, self.s.current[k]);
    }

    fn greedy(&mut self, keys: &[usize], remaining: &mut i32) -> Value {
        let mut last = None;
        while *remaining > 0 {
            let mut best = None;
            for &k in keys {
                if self.s.current[k] >= self.s.packer.stats[k].max {
                    continue;
                }
                self.s.set(k, self.s.current[k] + 1);
                let v = self.value();
                if self.s.current[k] == 0 {
                    self.restore(k);
                } else {
                    self.s.set(k, self.s.current[k]);
                }
                if best.is_none_or(|(_, prev)| v.better(prev)) {
                    best = Some((k, v));
                }
            }
            let Some((k, v)) = best else { break };
            self.add(k, 1);
            last = Some(v);
            *remaining -= 1;
        }
        last.unwrap_or_else(|| self.value())
    }

    fn refine(&mut self, keys: &[usize], mut score: Value) -> Value {
        loop {
            let mut single = None;
            for &a in keys {
                if self.s.current[a] == 0 {
                    continue;
                }
                for &b in keys {
                    if b == a || self.s.current[b] >= self.s.packer.stats[b].max {
                        continue;
                    }
                    self.add(a, -1);
                    self.add(b, 1);
                    let v = self.value();
                    if v.better(score) {
                        score = v;
                        single = Some((a, b));
                    }
                    self.add(b, -1);
                    self.add(a, 1);
                }
            }
            if let Some((a, b)) = single {
                self.add(a, -1);
                self.add(b, 1);
                continue;
            }

            let mut double = None;
            for (i, &a) in keys.iter().enumerate() {
                if self.s.current[a] == 0 {
                    continue;
                }
                for &b in &keys[i..] {
                    if self.s.current[b] <= (a == b) as i32 {
                        continue;
                    }
                    for (j, &c) in keys.iter().enumerate() {
                        if c == a || c == b || self.s.current[c] >= self.s.packer.stats[c].max {
                            continue;
                        }
                        for &d in &keys[j..] {
                            if d == a
                                || d == b
                                || self.s.current[d] + (c == d) as i32 >= self.s.packer.stats[d].max
                            {
                                continue;
                            }
                            self.add(a, -1);
                            self.add(b, -1);
                            self.add(c, 1);
                            self.add(d, 1);
                            let v = self.value();
                            if v.better(score) {
                                score = v;
                                double = Some((a, b, c, d));
                            }
                            self.add(d, -1);
                            self.add(c, -1);
                            self.add(b, 1);
                            self.add(a, 1);
                        }
                    }
                }
            }
            let Some((a, b, c, d)) = double else {
                return score;
            };
            self.add(a, -1);
            self.add(b, -1);
            self.add(c, 1);
            self.add(d, 1);
        }
    }

    fn restore(&self, k: usize) {
        let stat = &self.s.packer.stats[k];
        if stat.col >= 0 {
            unsafe {
                *buffer().add(stat.col as usize) = stat.base;
            }
        }
    }

    fn reset(&mut self) {
        self.s.current.fill(0);
        for i in 0..N {
            self.restore(i);
        }
    }

    fn warm(&mut self, a: &mut Record, refine: bool) -> Value {
        let indices = a.keys.map(|k| k as usize);
        let keys = &indices[..a.active as usize];
        let mut remaining = a.remaining as i32;
        let mut score = if remaining < 0 {
            remaining = a.budget as i32;
            self.greedy(keys, &mut remaining)
        } else {
            for (i, &k) in keys.iter().enumerate() {
                self.s.current[k] = a.counts[i] as i32;
                let col = self.s.packer.stats[k].col;
                if col >= 0 {
                    unsafe {
                        *buffer().add(col as usize) = a.stats[i];
                    }
                }
            }
            Value {
                total: a.warm_total,
                deficit: a.warm_deficit,
            }
        };
        if refine && remaining == 0 && keys.len() >= 2 {
            score = self.refine(keys, score);
        }
        for (i, &k) in keys.iter().enumerate() {
            a.counts[i] = self.s.current[k] as f64;
            let col = self.s.packer.stats[k].col;
            if col >= 0 {
                a.stats[i] = unsafe { *buffer().add(col as usize) };
            }
        }
        a.warm_total = score.total;
        a.warm_deficit = score.deficit;
        a.remaining = remaining as f64;
        score
    }

    fn minimum_er(&self, er: usize, budget: i32) -> i32 {
        let stat = &self.s.packer.stats[er];
        if stat.col < 0 || stat.max == 0 || self.value().deficit <= 1e-9 {
            return 0;
        }
        let mut lo = 1;
        let mut hi = budget.min(stat.max);
        self.s.set(er, hi);
        let target = self.value().deficit;
        while lo < hi {
            let mid = (lo + hi) / 2;
            self.s.set(er, mid);
            if self.value().deficit <= target + 1e-9 {
                hi = mid;
            } else {
                lo = mid + 1;
            }
        }
        self.s.set(er, lo);
        lo
    }

    fn set_group(&mut self, i: usize, total: i32) {
        let s = &mut self.s;
        let group = s.groups[i];
        let pct = total.min(s.packer.stats[group.pct].max);
        s.current[group.pct] = pct;
        s.set(group.pct, pct);
        if group.flat >= 0 {
            let flat = group.flat as usize;
            s.current[flat] = total - pct;
            s.set(flat, total - pct);
        }
    }

    fn can_beat(&mut self, budget: i32) -> bool {
        if !self.inner {
            return self.value().can_beat(self.s.incumbent);
        }
        let s = &mut self.s;
        let cr = s.packer.stats[s.cr].max;
        let cd = s.packer.stats[s.cd].max;
        if self.cr_mono {
            s.crit_bound(budget.min(cr + cd), 0, cr, cd, self.concave)
        } else {
            (0..=cr.min(budget)).any(|r| s.pair(r, cd.min(budget - r)).can_beat(s.incumbent))
        }
    }

    fn split(&mut self, total: i32) -> Option<(i32, Value)> {
        let s = &mut self.s;
        let mut lo = 0.max(total - s.packer.stats[s.cd].max);
        let mut hi = total.min(s.packer.stats[s.cr].max);
        if !self.cr_mono {
            let mut best = (lo, s.pair(lo, total - lo));
            for r in lo + 1..=hi {
                let v = s.pair(r, total - r);
                if v.better(best.1) {
                    best = (r, v);
                }
            }
            return Some(best);
        }
        let corner = s.pair(hi, total - lo);
        if !corner.can_beat(s.incumbent) {
            return None;
        }
        if self.concave {
            while lo < hi {
                let mid = (lo + hi) / 2;
                let a = s.pair(mid, total - mid);
                let b = s.pair(mid + 1, total - mid - 1);
                if b.deficit < a.deficit - 1e-9
                    || (b.deficit <= a.deficit + 1e-9 && b.total > a.total)
                {
                    lo = mid + 1;
                } else {
                    hi = mid;
                }
            }
            s.hint = lo;
            return Some((lo, s.pair(lo, total - lo)));
        }
        // Every split inside the cap interval is feasible in KQMS.
        let mut c = Crit::new(s, total, u32::MAX);
        c.hint::<false>(lo, hi);
        if corner.can_beat(c.threshold) {
            c.visit::<false>(lo, hi);
        }
        if c.hit < 0 {
            return None;
        }
        c.search.hint = c.hit;
        Some((c.hit, c.threshold))
    }

    fn leaf(&mut self, rem: i32) {
        if !(0..=self.s.limits.max_crit).contains(&rem) {
            return;
        }
        let value = if self.inner {
            let Some((cr, v)) = self.split(rem) else {
                return;
            };
            self.s.current[self.s.cr] = cr;
            self.s.current[self.s.cd] = rem - cr;
            v
        } else {
            self.value()
        };
        if value.better(self.s.incumbent) {
            self.s.incumbent = value;
            self.s.best = self.s.current;
            self.s.found = true;
        }
    }

    fn enumerate(&mut self, i: usize, rem: i32, caps: &Counts, suffix: &[i32; N + 1]) {
        if i == self.s.g {
            return self.leaf(rem);
        }
        let lo = 0.max(rem - suffix[i + 1] - self.s.limits.max_crit);
        for v in lo..=rem.min(caps[i]) {
            self.set_group(i, v);
            self.enumerate(i + 1, rem - v, caps, suffix);
        }
    }

    fn branch(&mut self, mut b: Bounds) {
        if !self.s.limits.simplex(self.s.g, &mut b) {
            return;
        }
        let mut rem = self.s.limits.remaining;
        let (mut widest, mut split) = (0, 0);
        for i in 0..self.s.g {
            rem -= b.lo[i];
            let span = b.hi[i] - b.lo[i];
            if span > widest {
                widest = span;
                split = i;
            }
            self.set_group(i, b.hi[i]);
        }
        if widest == 0 {
            return self.leaf(rem);
        }
        if !self.can_beat(rem) {
            return;
        }
        let mid = (b.lo[split] + b.hi[split]) / 2;
        let mut left = b;
        left.hi[split] = mid;
        self.branch(left);
        b.lo[split] = mid + 1;
        self.branch(b);
    }
}

// The KQMS runtime reuses the tier input area. See wasmKqms.ts for the layout.
unsafe fn read(a: &Record, score: Score) -> Kqms {
    let stats = core::array::from_fn(|i| {
        let col = *buffer().add(257 + i) as i32;
        Stat {
            col,
            base: if col < 0 {
                0.
            } else {
                *buffer().add(col as usize)
            },
            max: a.caps[i] as i32,
            step: a.steps[i],
            ..Stat::default()
        }
    });
    let s = Search {
        score,
        packer: Packer {
            stats,
            ..Packer::default()
        },
        groups: [Group::default(); N],
        g: a.groups as usize,
        limits: Limits::default(),
        cr: a.cr as usize,
        cd: a.cd as usize,
        hint: -1,
        incumbent: Value {
            total: a.total,
            deficit: a.deficit,
        },
        current: Counts::default(),
        best: Counts::default(),
        found: false,
    };
    Kqms {
        s,
        inner: a.inner != 0.,
        cr_mono: a.cr_mono != 0.,
        concave: a.concave != 0.,
    }
}

#[no_mangle]
pub unsafe extern "C" fn kqms_screen(score: Score, refine: bool) {
    let a = &mut *(&raw mut INPUT).cast::<Record>();
    read(a, score).warm(a, refine);
}

#[no_mangle]
pub unsafe extern "C" fn kqms_exact(score: Score) -> bool {
    let a = &mut *(&raw mut INPUT).cast::<Record>();
    let mut k = read(a, score);
    let er = a.er as usize;
    let budget = a.budget as i32;
    let branch = a.branch != 0.;
    let cutoff = a.cutoff != 0.;
    let fixed = if a.fix_er != 0. {
        k.minimum_er(er, budget)
    } else {
        0
    };

    let mut root = Bounds::default();
    let s = &mut k.s;
    if k.inner {
        s.limits.max_crit = s.packer.stats[s.cr].max + s.packer.stats[s.cd].max;
    }
    let mut suffix = [0; N + 1];
    for i in (0..s.g).rev() {
        let pct = a.pct[i] as usize;
        let flat = a.flat[i] as i32;
        let extra = if flat >= 0 {
            s.packer.stats[flat as usize].max
        } else {
            0
        };
        s.groups[i] = Group {
            pct,
            flat,
            ..Group::default()
        };
        root.hi[i] = s.packer.stats[pct].max + extra;
        suffix[i] = suffix[i + 1] + root.hi[i];
    }
    let target = (budget - fixed).min(suffix[0] + s.limits.max_crit);
    s.limits.remaining = target;
    if branch {
        for i in 0..k.s.g {
            root.hi[i] = root.hi[i].min(target);
            if cutoff {
                k.set_group(i, root.hi[i]);
            }
        }
        if cutoff && !k.can_beat(target) {
            return false;
        }
    }

    // The screen spends the full budget, independent of the exact search's fixed ER.
    if !cutoff || k.s.incumbent.deficit > 1e-9 || branch {
        k.reset();
        let warm = k.warm(a, true);
        if !cutoff || warm.better(k.s.incumbent) {
            k.s.best = k.s.current;
            k.s.incumbent = warm;
            k.s.found = true;
        }
        k.reset();
    }
    if fixed > 0 {
        k.s.current[er] = fixed;
        k.s.set(er, fixed);
    }
    if branch {
        k.branch(root);
    } else {
        k.enumerate(0, target, &root.hi, &suffix);
    }
    if k.s.found {
        for i in 0..N {
            a.best[i] = k.s.best[i] as f64;
        }
    }
    k.s.found
}
