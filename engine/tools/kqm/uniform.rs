//! Five fixed-line 5-star pieces, monotone outer groups and monotone CR/CD.
//! JS retains the root cutoff, warm start, analysis and final layout witness.
use super::{buffer, Score};

const N: usize = 10;
const P: usize = 5;
const MASKS: usize = 1 << P;
type Counts = [i32; N];

// Same f64 slots as bindUniform in wasmScreen.ts. Kept separate from the
// screen records so alternating searches never invalidate the bound problem.
static mut INPUT: [f64; 280] = [0.; 280];

#[no_mangle]
pub extern "C" fn uniform_buffer() -> *mut f64 {
    (&raw mut INPUT).cast()
}

#[derive(Clone, Copy, Default)]
struct Value {
    total: f64,
    deficit: f64,
}

impl Value {
    fn beats(self, other: Self, margin: f64) -> bool {
        self.deficit < other.deficit - 1e-9
            || (self.deficit <= other.deficit + 1e-9
                && self.total > other.total + other.total.abs() * margin)
    }
    fn better(self, other: Self) -> bool {
        self.beats(other, 1e-12)
    }
    fn can_beat(self, other: Self) -> bool {
        self.beats(other, 1e-13)
    }
}

#[derive(Clone, Copy, Default)]
struct Stat {
    col: i32,
    base: f64,
    step: f64,
    eligible: usize,
    max: i32,
    min_lines: [u8; 31], // at most five lines of six rolls each
}

#[derive(Clone, Copy, Default)]
struct Group {
    pct: usize,
    flat: i32,
    max_flat: i32,
    covers: bool,
}

struct Packer {
    stats: [Stat; N],
    m: usize,
    lines: [i32; P],
    total_lines: i32,
    capacity: [i32; MASKS],
}

// Fixed-line specialization of createTierPacker.isPackable. Only existence
// matters here. JS still chooses the canonical masks for the winning vector.
struct Packing<'a> {
    packer: &'a Packer,
    counts: &'a Counts,
    order: [usize; N],
    len: usize,
    min: [i32; N + 1],
    max: [i32; N + 1],
    available: [[i32; P]; N + 1],
    left: [i32; P],
    used: [i32; MASKS],
}

impl Packer {
    fn fits(&self, counts: &Counts) -> bool {
        let mut a = Packing {
            packer: self,
            counts,
            order: [0; N],
            len: 0,
            min: [0; N + 1],
            max: [0; N + 1],
            available: [[0; P]; N + 1],
            left: self.lines,
            used: [0; MASKS],
        };
        for k in 0..self.m {
            let r = counts[k];
            if r == 0 {
                continue;
            }
            let stat = &self.stats[k];
            if r > stat.max {
                return false;
            }
            let mut j = a.len;
            while j > 0 {
                let prev = a.order[j - 1];
                let diff = self.stats[prev].eligible.count_ones() as i32
                    - stat.eligible.count_ones() as i32;
                if diff < 0 || (diff == 0 && counts[prev] >= r) {
                    break;
                }
                a.order[j] = prev;
                j -= 1;
            }
            a.order[j] = k;
            a.len += 1;
        }
        for i in (0..a.len).rev() {
            let k = a.order[i];
            let stat = &self.stats[k];
            a.min[i] = a.min[i + 1] + stat.min_lines[counts[k] as usize] as i32;
            a.max[i] = a.max[i + 1] + counts[k].min(stat.eligible.count_ones() as i32);
            for p in 0..P {
                a.available[i][p] = a.available[i + 1][p] + ((stat.eligible >> p) & 1) as i32;
            }
        }
        a.place(0, self.total_lines)
    }
}

impl Packing<'_> {
    fn place(&mut self, i: usize, need: i32) -> bool {
        if i == self.len {
            return need == 0;
        }
        if need < self.min[i] || need > self.max[i] {
            return false;
        }
        let k = self.order[i];
        let r = self.counts[k];
        let mut eligible = self.packer.stats[k].eligible;
        let mut required = 0;
        for p in 0..P {
            if self.left[p] > self.available[i][p] {
                return false;
            }
            if self.left[p] == 0 {
                eligible &= !(1 << p);
            } else if self.left[p] > self.available[i + 1][p] {
                required |= 1 << p;
            }
        }
        // Enumerate every subset containing the forced lines, including
        // single-roll stats. Hall's condition on all supersets of the new
        // mask guarantees that upgrades can be assigned to their lines.
        let optional = eligible & !required;
        let mut sub = optional;
        loop {
            let mask = required | sub;
            let n = mask.count_ones() as i32;
            let ups = r - n;
            if n > 0
                && ups >= 0
                && need - n >= self.min[i + 1]
                && need - n <= self.max[i + 1]
                && (ups == 0 || self.reserve(mask, ups))
            {
                for p in 0..P {
                    self.left[p] -= ((mask >> p) & 1) as i32;
                }
                if self.place(i + 1, need - n) {
                    return true;
                }
                for p in 0..P {
                    self.left[p] += ((mask >> p) & 1) as i32;
                }
                if ups > 0 {
                    self.adjust(mask, -ups);
                }
            }
            if sub == 0 {
                return false;
            }
            sub = (sub - 1) & optional;
        }
    }

    fn reserve(&mut self, mask: usize, ups: i32) -> bool {
        let mut s = mask;
        while s < MASKS {
            if self.used[s] + ups > self.packer.capacity[s] {
                return false;
            }
            s = (s + 1) | mask;
        }
        self.adjust(mask, ups);
        true
    }
    fn adjust(&mut self, mask: usize, delta: i32) {
        let mut s = mask;
        while s < MASKS {
            self.used[s] += delta;
            s = (s + 1) | mask;
        }
    }
}

struct Search {
    score: Score,
    packer: Packer,
    groups: [Group; N],
    g: usize,
    caps: [(usize, i32); 30],
    num_caps: usize,
    remaining: i32,
    max_crit: i32,
    cr: usize,
    cd: usize,
    hint: i32,
    current: Counts,
    best: Counts,
    incumbent: Value,
    found: bool,
}

// Both critCanBeat and bestCritSplit visit the better upper bound first.
// DECIDE stops at the first passing probe. At a leaf, the feasible CR
// values are already known, and each improvement raises the threshold.
struct Crit<'a> {
    search: &'a mut Search,
    total: i32,
    feasible: u32,
    skip: i32,
    hit: i32,
    threshold: Value,
}

impl Search {
    fn set(&self, k: usize, count: i32) {
        let stat = &self.packer.stats[k];
        if stat.col >= 0 {
            unsafe {
                *buffer().add(stat.col as usize) = stat.base + count as f64 * stat.step;
            }
        }
    }

    fn pair(&self, cr: i32, cd: i32) -> Value {
        self.set(self.cr, cr);
        self.set(self.cd, cd);
        let mut deficit = 0.;
        let total = (self.score)(buffer(), &mut deficit);
        Value { total, deficit }
    }

    fn can_beat(&mut self, budget: i32) -> bool {
        let total = budget.min(self.max_crit);
        let lo = 0.max(total - self.packer.stats[self.cd].max);
        let hi = total.min(self.packer.stats[self.cr].max);
        if lo > hi {
            return false;
        }
        let mut c = Crit::new(self, total, 0);
        if c.hint::<true>(lo, hi) {
            return true;
        }
        if lo == hi && c.skip >= 0 {
            return false;
        }
        let corner = c.search.pair(hi, total - lo);
        if !corner.can_beat(c.threshold) {
            return false;
        }
        if lo == hi {
            c.search.hint = lo;
            return true;
        }
        c.visit::<true>(lo, hi)
    }

    fn leaf(&mut self, total: i32) {
        let lo = 0.max(total - self.packer.stats[self.cd].max);
        let hi = total.min(self.packer.stats[self.cr].max);
        let mut feasible = 0u32;
        for cr in lo..=hi {
            self.current[self.cr] = cr;
            self.current[self.cd] = total - cr;
            if self.packer.fits(&self.current) {
                feasible |= 1 << cr;
            }
        }
        if feasible == 0 {
            return;
        }
        let lo = feasible.trailing_zeros() as i32;
        let hi = 31 - feasible.leading_zeros() as i32;
        let (cr, value) = if lo == hi {
            (lo, self.pair(lo, total - lo))
        } else {
            let corner = self.pair(hi, total - lo);
            if !corner.can_beat(self.incumbent) {
                return;
            }
            let mut c = Crit::new(self, total, feasible);
            c.hint::<false>(lo, hi);
            if corner.can_beat(c.threshold) {
                c.visit::<false>(lo, hi);
            }
            if c.hit < 0 {
                return;
            }
            c.search.hint = c.hit;
            (c.hit, c.threshold)
        };
        if value.better(self.incumbent) {
            self.hint = cr;
            self.incumbent = value;
            self.best = self.current;
            self.best[self.cr] = cr;
            self.best[self.cd] = total - cr;
            self.found = true;
        }
    }
}

impl<'a> Crit<'a> {
    fn new(search: &'a mut Search, total: i32, feasible: u32) -> Self {
        Self {
            threshold: search.incumbent,
            search,
            total,
            feasible,
            skip: -1,
            hit: -1,
        }
    }
    fn hint<const DECIDE: bool>(&mut self, lo: i32, hi: i32) -> bool {
        if self.search.hint < 0 {
            return false;
        }
        let r = self.search.hint.clamp(lo, hi);
        let done = self.probe::<DECIDE>(r);
        self.skip = r;
        done
    }
    fn probe<const DECIDE: bool>(&mut self, r: i32) -> bool {
        if r == self.skip || (!DECIDE && self.feasible & (1 << r) == 0) {
            return false;
        }
        let value = self.search.pair(r, self.total - r);
        if DECIDE {
            if value.can_beat(self.threshold) {
                self.search.hint = r;
                return true;
            }
        } else if value.better(self.threshold) {
            self.threshold = value;
            self.hit = r;
        }
        false
    }
    fn visit<const DECIDE: bool>(&mut self, a: i32, b: i32) -> bool {
        let mid = (a + b) / 2;
        if b - a <= 2 {
            return (b - a == 2 && self.probe::<DECIDE>(mid))
                || self.probe::<DECIDE>(a)
                || (a != b && self.probe::<DECIDE>(b));
        }
        if self.probe::<DECIDE>(mid) {
            return true;
        }
        let left = if mid - 1 == a {
            if self.probe::<DECIDE>(a) {
                return true;
            }
            None
        } else {
            Some(self.search.pair(mid - 1, self.total - a))
        };
        let right = self.search.pair(b, self.total - (mid + 1));
        let go_l = left.is_some_and(|v| v.can_beat(self.threshold));
        let go_r = right.can_beat(self.threshold);
        if go_r && (!go_l || right.better(left.unwrap())) {
            self.visit::<DECIDE>(mid + 1, b)
                || (go_l
                    && left.unwrap().can_beat(self.threshold)
                    && self.visit::<DECIDE>(a, mid - 1))
        } else {
            (go_l && self.visit::<DECIDE>(a, mid - 1))
                || (go_r && right.can_beat(self.threshold) && self.visit::<DECIDE>(mid + 1, b))
        }
    }
}

#[derive(Clone, Copy, Default)]
struct Bounds {
    lo: Counts,
    hi: Counts,
}

impl Search {
    fn simplex(&self, b: &mut Bounds) -> bool {
        let min = self.remaining - self.max_crit;
        for _ in 0..2 {
            let low: i32 = b.lo[..self.g].iter().sum();
            let high: i32 = b.hi[..self.g].iter().sum();
            if low > self.remaining || high < min {
                return false;
            }
            let mut changed = false;
            for i in 0..self.g {
                let lo = b.lo[i].max(min - high + b.hi[i]);
                let hi = b.hi[i].min(self.remaining - low + b.lo[i]);
                if lo > hi {
                    return false;
                }
                changed |= lo != b.lo[i] || hi != b.hi[i];
                b.lo[i] = lo;
                b.hi[i] = hi;
            }
            if !changed {
                break;
            }
        }
        true
    }

    fn tighten(&self, b: &mut Bounds) -> bool {
        if !self.simplex(b) {
            return false;
        }
        for &(mask, cap) in &self.caps[..self.num_caps] {
            let mut slack = cap;
            for i in 0..self.g {
                if mask & (1 << i) != 0 {
                    slack -= b.lo[i];
                }
            }
            if slack < 0 {
                return false;
            }
            for i in 0..self.g {
                if mask & (1 << i) != 0 {
                    b.hi[i] = b.hi[i].min(slack + b.lo[i]);
                }
            }
        }
        self.simplex(b)
    }

    fn expand(&mut self, i: usize, rolls: &Counts, crit: i32) {
        if i == self.g {
            return self.leaf(crit);
        }
        let group = self.groups[i];
        let total = rolls[i];
        let min_flat = 0.max(total - self.packer.stats[group.pct].max);
        let max_flat = group
            .max_flat
            .min(if group.covers { total / 2 } else { total });
        for flat in min_flat..=max_flat {
            self.current[group.pct] = total - flat;
            self.set(group.pct, total - flat);
            if group.flat >= 0 {
                self.current[group.flat as usize] = flat;
                self.set(group.flat as usize, flat);
            }
            self.expand(i + 1, rolls, crit);
        }
    }

    fn branch(&mut self, mut b: Bounds) {
        if !self.tighten(&mut b) {
            return;
        }
        let mut crit = self.remaining;
        let mut widest = 0;
        let mut split = 0;
        for i in 0..self.g {
            crit -= b.lo[i];
            let span = b.hi[i] - b.lo[i];
            if span > widest {
                widest = span;
                split = i;
            }
        }
        if widest == 0 {
            if (0..=self.max_crit).contains(&crit) {
                self.expand(0, &b.lo, crit);
            }
            return;
        }
        for i in 0..self.g {
            let group = self.groups[i];
            let pct = b.hi[i].min(self.packer.stats[group.pct].max);
            self.set(group.pct, pct);
            if group.flat >= 0 {
                let flat = group.flat as usize;
                if pct == b.hi[i] {
                    // setGroupUpper restores the base directly, preserving signed zero.
                    let stat = &self.packer.stats[flat];
                    if stat.col >= 0 {
                        unsafe {
                            *buffer().add(stat.col as usize) = stat.base;
                        }
                    }
                } else {
                    self.set(flat, b.hi[i] - pct);
                }
            }
        }
        if !self.can_beat(crit) {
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

#[no_mangle]
pub unsafe extern "C" fn uniform(score: Score) -> bool {
    let a = &mut *(&raw mut INPUT);
    let mut packer = Packer {
        stats: [Stat::default(); N],
        m: a[0] as usize,
        lines: core::array::from_fn(|i| a[10 + i] as i32),
        total_lines: a[9] as i32,
        capacity: core::array::from_fn(|i| a[15 + i] as i32),
    };
    let mut current = [0; N];
    for k in 0..packer.m {
        let j = 47 + 5 * k;
        let col = a[j] as i32;
        let mut stat = Stat {
            col,
            base: if col < 0 {
                0.
            } else {
                *buffer().add(col as usize)
            },
            step: a[j + 1],
            eligible: a[j + 2] as usize,
            max: a[j + 3] as i32,
            min_lines: [0; 31],
        };
        let min = a.as_ptr().add(240).cast::<u8>().add(31 * k);
        core::ptr::copy_nonoverlapping(min, stat.min_lines.as_mut_ptr(), 31);
        packer.stats[k] = stat;
        current[k] = a[j + 4] as i32;
    }
    let mut root = Bounds::default();
    let g = a[1] as usize;
    let mut groups = [Group::default(); N];
    for i in 0..g {
        let j = 97 + 6 * i;
        groups[i] = Group {
            pct: a[j] as usize,
            flat: a[j + 1] as i32,
            max_flat: a[j + 2] as i32,
            covers: a[j + 3] != 0.,
        };
        root.lo[i] = a[j + 4] as i32;
        root.hi[i] = a[j + 5] as i32;
    }
    let mut search = Search {
        score,
        packer,
        groups,
        g,
        current,
        cr: a[2] as usize,
        cd: a[3] as usize,
        remaining: a[4] as i32,
        hint: a[5] as i32,
        incumbent: Value {
            total: a[6],
            deficit: a[7],
        },
        num_caps: a[8] as usize,
        caps: core::array::from_fn(|i| (a[157 + 2 * i] as usize, a[158 + 2 * i] as i32)),
        max_crit: a[227] as i32,
        best: [0; N],
        found: false,
    };
    search.branch(root);
    if search.found {
        for i in 0..search.packer.m {
            a[217 + i] = search.best[i] as f64;
        }
    }
    search.found
}
