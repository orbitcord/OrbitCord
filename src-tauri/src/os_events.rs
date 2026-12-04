//! Cross-platform, near-zero-CPU OS sleep/wake and network-interface change
//! watcher in Rust. Replaces Electron's `powerMonitor` + `network-watch.cjs`.
use std::net::{IpAddr, UdpSocket};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OsEvent {
    Wake,
    NetworkChanged,
}

fn current_route_ip() -> Option<IpAddr> {
    // Pure kernel routing table lookup (no packets are transmitted over UDP).
    let sock = UdpSocket::bind("0.0.0.0:0").ok()?;
    sock.connect("1.1.1.1:80").ok()?;
    Some(sock.local_addr().ok()?.ip())
}

/// Spawns a single low-frequency background watcher thread (~12 syscalls/min)
/// that detects OS sleep/wake jumps and default-route IP changes.
pub fn spawn_watcher<F>(on_event: F) -> Arc<AtomicBool>
where
    F: Fn(OsEvent) + Send + 'static,
{
    let stop = Arc::new(AtomicBool::new(false));
    let stop_bg = stop.clone();
    let _ = std::thread::Builder::new()
        .name("lowcord-os-events".into())
        .spawn(move || {
            let mut last_wall = SystemTime::now();
            let mut last_mono = Instant::now();
            let mut last_ip = current_route_ip();

            while !stop_bg.load(Ordering::Relaxed) {
                std::thread::sleep(Duration::from_secs(5));
                if stop_bg.load(Ordering::Relaxed) {
                    break;
                }
                let now_wall = SystemTime::now();
                let now_mono = Instant::now();

                let wall_delta = now_wall
                    .duration_since(last_wall)
                    .unwrap_or_else(|_| Duration::from_secs(0));
                let mono_delta = now_mono.saturating_duration_since(last_mono);

                // If wall clock jumped >15s ahead of the 5s sleep interval,
                // the machine just resumed from sleep/hibernation.
                if wall_delta > mono_delta + Duration::from_secs(15)
                    || mono_delta > Duration::from_secs(20)
                {
                    on_event(OsEvent::Wake);
                }

                let ip = current_route_ip();
                if ip != last_ip {
                    last_ip = ip;
                    if ip.is_some() {
                        on_event(OsEvent::NetworkChanged);
                    }
                }

                last_wall = now_wall;
                last_mono = now_mono;
            }
        });
    stop
}
