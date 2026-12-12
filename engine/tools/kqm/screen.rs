#![no_std]
use core::panic::PanicInfo;
mod uniform;

#[panic_handler]
fn panic(_: &PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

// One worker-local scratch area. First 256 slots are the original problem columns.
// Followed by deficit, substat indices/values, then five [mask, lines, ups, scale, eligible, randomUps].
static mut BUFFER: [f64; 307] = [0.0; 307];
#[no_mangle]
pub extern "C" fn buffer() -> *mut f64 {
    (&raw mut BUFFER).cast()
}
type Score = extern "C" fn(*const f64, *mut f64) -> f64;

#[no_mangle]
pub unsafe extern "C" fn screen(score: Score) -> f64 {
    let p = buffer();
    let deficit = p.add(256);
    let mut remaining = [0usize; 5];
    let mut order = [[0usize; 4]; 5];
    let mut used = [0usize; 5];
    let mut upgrades = [[0usize; 10]; 5];
    let mut ups = [0usize; 5];
    for i in 0..5 {
        let spec = p.add(277 + 6 * i);
        remaining[i] = *spec as usize;
        ups[i] = *spec.add(2) as usize;
    }
    for line in [true, false] {
        loop {
            let mut best = None;
            let mut total = 0.0f64;
            let mut loss = 0.0;
            let mut seen = [0usize; 50];
            let mut scores = [(0.0, 0.0); 50];
            let mut len = 0;
            for i in 0..5 {
                let spec = p.add(277 + 6 * i);
                let scale = *spec.add(3);
                let lines = *spec.add(1) as usize;
                if (line && used[i] == lines) || (!line && ups[i] == 0) {
                    continue;
                }
                let mut mask = remaining[i];
                let mut k = 0;
                loop {
                    let j = if line {
                        if mask == 0 {
                            break;
                        }
                        let bit = mask.trailing_zeros() as usize;
                        mask &= mask - 1;
                        bit
                    } else {
                        if k == used[i] {
                            break;
                        }
                        k += 1;
                        order[i][k - 1]
                    };
                    // Preserve even redundant probes when the original applies and undoes a delta.
                    let mut key = j * 2 + (scale != 1.0) as usize;
                    if line {
                        let others = if lines < 4 {
                            remaining[i] ^ (1 << j)
                        } else {
                            0
                        };
                        let m = (*spec.add(4) as usize) - used[i];
                        key |= (others << 16)
                            | (m << 12)
                            | (lines << 8)
                            | ((*spec.add(5) as usize) << 5);
                    }
                    // betterScore's tolerances are not transitive. Compare cached probes again.
                    let (candidate, d) =
                        if let Some(hit) = seen[..len].iter().position(|&k| k == key) {
                            scores[hit]
                        } else {
                            let cell = p.add(*p.add(257 + j) as usize);
                            let delta = scale * *p.add(267 + j);
                            *cell += delta;
                            let candidate = score(p, deficit);
                            *cell -= delta;
                            let result = (candidate, *deficit);
                            seen[len] = key;
                            scores[len] = result;
                            len += 1;
                            result
                        };
                    if best.is_none()
                        || d < loss - 1e-9
                        || (d <= loss + 1e-9 && candidate > total + total.abs() * 1e-12)
                    {
                        best = Some((i, j, scale));
                        total = candidate;
                        loss = d;
                    }
                }
            }
            let Some((i, j, scale)) = best else { break };
            let before = if line {
                remaining[i] ^= 1 << j;
                order[i][used[i]] = j;
                used[i] += 1;
                0.0
            } else {
                ups[i] -= 1;
                upgrades[i][j] += 1;
                (upgrades[i][j] as f64) * scale
            };
            let after = (1 + upgrades[i][j]) as f64 * scale;
            *p.add(*p.add(257 + j) as usize) += (after - before) * *p.add(267 + j);
        }
    }
    score(p, deficit)
}
