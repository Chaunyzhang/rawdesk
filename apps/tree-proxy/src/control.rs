//! The wiring layer authenticates each socket and installs the supervisor's binding.
//! Frames cannot choose their own role, active round, or connection generation.
use crate::platform::{LocalListener, LocalStream};
use crate::{
    base, invalid,
    process::{self, Pipes},
    same_tree, slot,
    spool::{Cursor, InstanceConfig, RawOutput, Spool, FRAGMENT_BYTES},
    tree::*,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use rawdesk_contracts::AuthenticatedRoundLink;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::{
    io::{self, BufRead, BufReader, Read, Write},
    net::Shutdown,
    path::{Path, PathBuf},
    process::Command,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, RwLock,
    },
    thread::{self, JoinHandle},
};

/// Bind the three endpoints inside the launch's private short socket directory.
pub struct Endpoints {
    pub control: LocalListener,
    pub output: LocalListener,
    pub input_ack: LocalListener,
}

impl Endpoints {
    pub fn bind(dir: &Path) -> io::Result<Self> {
        Ok(Self {
            control: LocalListener::bind(dir.join("control.sock"))?,
            output: LocalListener::bind(dir.join("output.sock"))?,
            input_ack: LocalListener::bind(dir.join("input-ack.sock"))?,
        })
    }
}

pub struct Binding {
    pub peer: base::InstanceAddress,
    pub engine_launch_id: String,
    pub connection_generation: i64,
    pub consumer: Consumer,
}

/// Shared by the independently authenticated control, replay and input/ack sockets for a role.
#[derive(Clone)]
pub struct Connection(Arc<Session>);
struct Session {
    binding: Binding,
    current: AtomicBool,
    replay: Mutex<Option<LocalStream>>,
}

pub struct Proxy {
    pub file_descriptor_limit: i64,
    pub endpoints: Endpoints,
    pub pipes: Pipes,
    pub output: Arc<RawOutput>,
    tree: TreeRef,
    round: RwLock<Option<RoundRef>>,
    timing_log: PathBuf,
    trace_stdin: AtomicBool,
    links: Links,
}

struct Links {
    local: base::InstanceAddress,
    peers: [RwLock<Option<Connection>>; 3],
}

pub struct Identity {
    pub boot_id: String,
    pub executable_digest: String,
    pub proxy: ProcessIdentity,
    pub agent: Option<ProcessIdentity>,
}

fn check_round(a: &RoundRef, b: &RoundRef) -> bool {
    a.role.world_id == b.role.world_id
        && a.role.role_id == b.role.role_id
        && a.role.device_id == b.role.device_id
        && a.role.instance_id == b.role.instance_id
        && a.attempt_id == b.attempt_id
        && a.occupancy_generation == b.occupancy_generation
        && a.round_id == b.round_id
        && a.session_id == b.session_id
}

fn check(
    header: &FrameHeader,
    tree: &TreeRef,
    expected: &TreeRef,
    local: &base::InstanceAddress,
    binding: &Binding,
) -> io::Result<()> {
    header
        .check_inbound(&AuthenticatedRoundLink {
            local,
            peer: &binding.peer,
            engine_launch_id: &binding.engine_launch_id,
            connection_generation: binding.connection_generation,
        })
        .map_err(|code| invalid(serde_json::to_value(code).unwrap().as_str().unwrap()))?;
    if !same_tree(tree, expected) {
        return Err(invalid("WRITE_CONFLICT"));
    }
    Ok(())
}

fn reply_header(mut h: FrameHeader) -> FrameHeader {
    std::mem::swap(&mut h.sender, &mut h.receiver);
    h
}

fn read_line<T: DeserializeOwned>(r: &mut impl BufRead, limit: usize) -> io::Result<Option<T>> {
    let mut line = Vec::new();
    if r.take(limit as u64).read_until(b'\n', &mut line)? == 0 {
        return Ok(None);
    }
    if line.last() != Some(&b'\n') {
        return Err(invalid("incomplete or oversized frame"));
    }
    Ok(Some(serde_json::from_slice(&line)?))
}
fn send(w: &mut LocalStream, frame: &impl Serialize) -> io::Result<()> {
    let mut line = serde_json::to_vec(frame)?;
    line.push(b'\n');
    w.write_all(&line)
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Control {
    Challenge(TreeChallenge),
    Stop(TreeStop),
    Interrupt(TreeInterrupt),
}
#[derive(Deserialize)]
#[serde(untagged)]
enum Input {
    Stdin(TreeInput),
    Ack(StreamAck),
}

impl Proxy {
    /// Run in a freshly exec'd per-tree process. Both directories are assigned by the supervisor.
    pub fn start(
        local: base::InstanceAddress,
        tree: TreeRef,
        config_file: &Path,
        spool_dir: &Path,
        socket_dir: &Path,
        command: &mut Command,
    ) -> io::Result<Arc<Self>> {
        Self::start_owned(
            local,
            tree,
            config_file,
            spool_dir,
            socket_dir,
            command,
            None,
        )
    }

    pub fn start_owned(
        local: base::InstanceAddress,
        tree: TreeRef,
        config_file: &Path,
        spool_dir: &Path,
        socket_dir: &Path,
        command: &mut Command,
        origin: Option<RemoteRoundRef>,
    ) -> io::Result<Arc<Self>> {
        Self::launch(
            local,
            tree,
            config_file,
            spool_dir,
            socket_dir,
            command,
            process::initialize()?,
            origin,
        )
    }

    fn launch(
        local: base::InstanceAddress,
        tree: TreeRef,
        config_file: &Path,
        spool_dir: &Path,
        socket_dir: &Path,
        command: &mut Command,
        file_descriptor_limit: i64,
        origin: Option<RemoteRoundRef>,
    ) -> io::Result<Arc<Self>> {
        let config = InstanceConfig::read(config_file)?;
        let endpoints = Endpoints::bind(socket_dir)?;
        let output = Arc::new(RawOutput::new(Spool::open_owned(
            spool_dir,
            tree.clone(),
            &config,
            origin,
        )?));
        let pipes = Pipes::spawn(command, output.clone())?;
        Ok(Arc::new(Self {
            file_descriptor_limit,
            endpoints,
            pipes,
            output,
            tree,
            round: RwLock::new(None),
            timing_log: config_file
                .with_file_name("logs")
                .join("delivery-timing.jsonl"),
            trace_stdin: AtomicBool::new(false),
            links: Links {
                local,
                peers: Default::default(),
            },
        }))
    }

    /// Called once per verified replacement, never from an inbound frame's claimed identity.
    pub fn attach(&self, binding: Binding) -> io::Result<Connection> {
        self.links.attach(&self.output, binding)
    }

    pub fn set_active_round(&self, round: Option<RoundRef>) -> io::Result<()> {
        let sealed = self.output.seal();
        self.trace_stdin.store(
            round.is_some() && self.timing_log.is_file(),
            Ordering::Relaxed,
        );
        *self.round.write().unwrap() = round;
        sealed
    }

    /// Independent worker and descriptor. An output subscriber cannot fill this socket or queue.
    pub fn serve_control(
        self: &Arc<Self>,
        peer: Connection,
        mut socket: LocalStream,
        identity: Arc<Identity>,
    ) -> JoinHandle<io::Result<()>> {
        let proxy = Arc::clone(self);
        thread::spawn(move || {
            let mut r = BufReader::new(socket.try_clone()?);
            while let Some(command) = read_line(&mut r, FRAGMENT_BYTES)? {
                match command {
                    Control::Challenge(c) => {
                        let report =
                            proxy
                                .links
                                .checked(&peer, &c.header, &c.tree, &proxy.tree, || {
                                    #[cfg(target_os = "linux")]
                                    proxy.pipes.verify_membership()?;
                                    Ok(TreeIdentityReport {
                                        header: reply_header(c.header.clone()),
                                        kind: TreeIdentityReportKind::TreeIdentity,
                                        tree: c.tree.clone(),
                                        challenge: c.challenge,
                                        boot_id: identity.boot_id.clone(),
                                        proxy: identity.proxy.clone(),
                                        agent: identity.agent.clone(),
                                        executable_digest: identity.executable_digest.clone(),
                                        file_descriptor_limit: proxy.file_descriptor_limit,
                                        unconfirmed_bytes: proxy.output.unconfirmed_bytes() as i64,
                                        active_round: proxy.round.read().unwrap().clone(),
                                        positions: proxy.output.positions().into(),
                                    })
                                })?;
                        send(&mut socket, &report)?;
                    }
                    Control::Stop(c) => {
                        let receipt =
                            proxy.control_round(&peer, c.header, c.tree, c.round, |_| {
                                proxy.pipes.stop_group()
                            })?;
                        send(&mut socket, &receipt)?;
                    }
                    Control::Interrupt(c) => {
                        let receipt = proxy.control_round(&peer, c.header, c.tree, c.round, |id| {
                            let mut frame = serde_json::to_vec(&serde_json::json!({
                                "type": "control_request", "request_id": id, "request": {"subtype": "interrupt"}
                            }))?;
                            frame.push(b'\n');
                            proxy.pipes.stdin.lock().unwrap().write_all(&frame)
                        })?;
                        send(&mut socket, &receipt)?;
                    }
                }
            }
            Ok(())
        })
    }

    fn control_round(
        &self,
        peer: &Connection,
        header: FrameHeader,
        tree: TreeRef,
        round: RoundRef,
        apply: impl FnOnce(&str) -> io::Result<()>,
    ) -> io::Result<TreeControlReceipt> {
        self.links.checked(peer, &header, &tree, &self.tree, || {
            let active = self.round.read().unwrap();
            if !matches!(peer.0.binding.consumer, Consumer::Engine)
                || !active.as_ref().is_some_and(|r| check_round(r, &round))
            {
                return Err(invalid("WRITE_CONFLICT"));
            }
            let outcome = if apply(&header.request_id).is_ok() {
                Outcome::OsAcknowledged
            } else {
                Outcome::Unconfirmed
            };
            Ok(TreeControlReceipt {
                header: reply_header(header.clone()),
                tree: tree.clone(),
                round,
                kind: TreeControlReceiptKind::TreeControlReceipt,
                outcome,
                persisted: false,
            })
        })
    }

    pub fn acknowledge(&self, peer: &Connection, ack: &StreamAck) -> io::Result<()> {
        self.links.ack(peer, &self.tree, &self.output, ack)
    }

    /// Fixed-role engine/archive sockets carry one ACK. The receipt follows
    /// application of that cursor, independent of the request writer's FIN.
    pub fn serve_ack(&self, peer: &Connection, mut socket: LocalStream) -> io::Result<()> {
        let ack: StreamAck = read_line(&mut BufReader::new(&socket), 1 << 20)?
            .ok_or_else(|| invalid("missing acknowledgement"))?;
        self.acknowledge(peer, &ack)?;
        send(&mut socket, &ack)
    }

    pub fn serve_input(&self, peer: &Connection, socket: LocalStream) -> io::Result<()> {
        let mut r = BufReader::new(socket);
        let mut partial = Vec::new();
        while let Some(command) = read_line(&mut r, 1 << 20)? {
            match command {
                Input::Ack(a) => self.acknowledge(peer, &a)?,
                Input::Stdin(input) => match self.write_input(peer, input, &mut partial) {
                    // An already-exited child's closed stdin must not close input-ack while output drains.
                    Err(err) if err.kind() == io::ErrorKind::BrokenPipe => {}
                    result => result?,
                },
            }
        }
        Ok(())
    }

    fn write_input(
        &self,
        peer: &Connection,
        input: TreeInput,
        partial: &mut Vec<u8>,
    ) -> io::Result<()> {
        if !matches!(peer.0.binding.consumer, Consumer::DriverHost) {
            return Err(invalid("ACCESS_DENIED"));
        }
        let bytes = STANDARD
            .decode(&input.bytes_base64)
            .map_err(|e| invalid(e.to_string()))?;
        let delivery = self
            .links
            .checked(peer, &input.header, &input.tree, &self.tree, || {
                if input.continued == Some(true) {
                    partial.extend_from_slice(&bytes);
                    return Ok(None);
                }
                // An incomplete host record owns no pipe lock. If that host stops, the
                // independent control writer can still write a complete interrupt line.
                let prefix = std::mem::take(partial);
                let round = if self.trace_stdin.load(Ordering::Relaxed) {
                    self.round.read().unwrap().clone()
                } else {
                    None
                };
                let mut pipe = self.pipes.stdin.lock().unwrap();
                if !prefix.is_empty() {
                    pipe.write_all(&prefix)?;
                }
                pipe.write_all(&bytes)?;
                Ok(round.and_then(|round| {
                    crate::delivery_timing::monotonic_ms().map(|at| (round, at, prefix))
                }))
            })?;
        if let Some((round, at, prefix)) = delivery {
            crate::delivery_timing::written(&self.timing_log, &round, at, &prefix, &bytes);
        }
        Ok(())
    }

    /// A challenge on the authenticated output socket subscribes from the role's durable cursor.
    pub fn serve_output(&self, peer: &Connection, mut socket: LocalStream) -> io::Result<()> {
        let subscribe: TreeChallenge = read_line(&mut BufReader::new(&socket), FRAGMENT_BYTES)?
            .ok_or_else(|| invalid("missing subscription"))?;
        let mut sequence =
            self.links
                .checked(peer, &subscribe.header, &subscribe.tree, &self.tree, || {
                    let mut current = peer.0.replay.lock().unwrap();
                    if current.is_some() {
                        return Err(invalid("output connection already registered"));
                    }
                    *current = Some(socket.try_clone()?);
                    Ok(
                        self.output.positions()[slot(&peer.0.binding.consumer)].contiguous_through
                            + 1,
                    )
                })?;
        let header = reply_header(subscribe.header);
        let mut cursor = Cursor::default();
        let result = (|| {
            while let Some(f) = self.output.next(sequence, &mut cursor, || {
                peer.0.current.load(Ordering::Acquire)
            })? {
                send(
                    &mut socket,
                    &f.into_frame(header.clone(), self.tree.clone()),
                )?;
                sequence += 1;
            }
            Ok(())
        })();
        peer.0.replay.lock().unwrap().take();
        result
    }
}

impl Links {
    /// Called once per verified replacement, never from an inbound frame's claimed identity.
    fn attach(&self, output: &RawOutput, binding: Binding) -> io::Result<Connection> {
        let mut slot = self.peers[slot(&binding.consumer)].write().unwrap();
        let old_replay = if let Some(old) = slot.as_ref() {
            let prev = &old.0.binding;
            if prev.engine_launch_id == binding.engine_launch_id
                && binding.connection_generation <= prev.connection_generation
            {
                return Err(invalid("WRITE_CONFLICT"));
            }
            old.0.current.store(false, Ordering::Release);
            old.0.replay.lock().unwrap().take()
        } else {
            None
        };
        let peer = Connection(Arc::new(Session {
            binding,
            current: AtomicBool::new(true),
            replay: Mutex::new(None),
        }));
        *slot = Some(peer.clone());
        drop(slot);
        output.wake_readers();
        if let Some(stream) = old_replay {
            let _ = stream.shutdown(Shutdown::Both);
        }
        Ok(peer)
    }

    fn checked<T>(
        &self,
        peer: &Connection,
        h: &FrameHeader,
        tree: &TreeRef,
        expected: &TreeRef,
        action: impl FnOnce() -> io::Result<T>,
    ) -> io::Result<T> {
        let binding = &peer.0.binding;
        let active = self.peers[slot(&binding.consumer)].read().unwrap();
        if !active.as_ref().is_some_and(|p| Arc::ptr_eq(&p.0, &peer.0)) {
            return Err(invalid("WRITE_CONFLICT"));
        }
        check(h, tree, expected, &self.local, binding)?;
        action()
    }

    fn ack(
        &self,
        peer: &Connection,
        tree: &TreeRef,
        output: &RawOutput,
        ack: &StreamAck,
    ) -> io::Result<()> {
        self.checked(peer, &ack.header, &ack.tree, tree, || {
            if slot(&peer.0.binding.consumer) != slot(&ack.position.consumer) {
                return Err(invalid("ACCESS_DENIED"));
            }
            output.ack(&ack.position)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        fs,
        time::{SystemTime, UNIX_EPOCH},
    };

    fn address(device: &str, instance: &str) -> base::InstanceAddress {
        base::InstanceAddress {
            device_id: device.into(),
            instance_id: instance.into(),
        }
    }
    fn binding(consumer: Consumer, generation: i64) -> Binding {
        Binding {
            peer: address("device-A", "instance-A"),
            engine_launch_id: "engine-1".into(),
            connection_generation: generation,
            consumer,
        }
    }
    fn ack(tree: &TreeRef, consumer: Consumer, generation: i64, through: i64) -> StreamAck {
        StreamAck {
            kind: StreamAckKind::TreeAck,
            tree: tree.clone(),
            header: FrameHeader {
                sender: InstanceAddress {
                    device_id: "device-A".into(),
                    instance_id: "instance-A".into(),
                },
                receiver: InstanceAddress {
                    device_id: "device-B".into(),
                    instance_id: "instance-B".into(),
                },
                request_id: "ack".into(),
                engine_launch_id: "engine-1".into(),
                protocol_major: 1,
                connection_generation: generation,
            },
            position: StreamPosition {
                consumer,
                stream: StreamPositionStream::RawOutput,
                contiguous_through: through,
                gaps: vec![],
            },
        }
    }

    #[test]
    fn missing_middle_segment_and_replaced_peer_preserve_the_contiguous_prefix() -> io::Result<()> {
        let dir = std::env::temp_dir().join(format!(
            "tree-spool-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let tree = TreeRef {
            tree_id: "tree-8".into(),
            launch_id: "launch-8".into(),
            tree_generation: 4,
        };
        let config = InstanceConfig::default();
        let mut spool = Spool::open(&dir, tree.clone(), &config)?;
        for seq in 1..=4_u8 {
            spool.append(&TreeOutputStream::Stdout, false, &[seq; 100])?;
            spool.seal()?;
        }
        drop(spool);
        let segment = |seq: i64| dir.join(format!("{seq:016x}.seg"));
        fs::remove_file(segment(3))?;
        let spool = Spool::open(&dir, tree.clone(), &config)?;
        let output = RawOutput::new(spool);
        let links = Links {
            local: address("device-B", "instance-B"),
            peers: Default::default(),
        };
        let engine = links.attach(&output, binding(Consumer::Engine, 1))?;
        let host = links.attach(&output, binding(Consumer::DriverHost, 1))?;
        let stale = links.attach(&output, binding(Consumer::Archive, 1))?;
        let archive = links.attach(&output, binding(Consumer::Archive, 2))?;
        links.ack(&engine, &tree, &output, &ack(&tree, Consumer::Engine, 1, 2))?;
        links.ack(
            &host,
            &tree,
            &output,
            &ack(&tree, Consumer::DriverHost, 1, 2),
        )?;
        let old_ack = ack(&tree, Consumer::Archive, 1, 2);
        assert!(links.ack(&stale, &tree, &output, &old_ack).is_err());
        assert!(links.ack(&archive, &tree, &output, &old_ack).is_err());
        let mut wrong_tree = ack(&tree, Consumer::Archive, 2, 2);
        wrong_tree.tree.tree_generation -= 1;
        assert!(links.ack(&archive, &tree, &output, &wrong_tree).is_err());
        links.ack(
            &archive,
            &tree,
            &output,
            &ack(&tree, Consumer::Archive, 2, 1),
        )?;
        assert!(links
            .ack(&engine, &tree, &output, &ack(&tree, Consumer::Engine, 1, 4))
            .is_err());
        drop(output);
        let spool = Spool::open(&dir, tree, &config)?;
        let positions = spool.positions();
        assert_eq!(
            positions.each_ref().map(|p| p.contiguous_through),
            [2, 2, 1]
        );
        for p in &positions {
            assert_eq!(p.gaps.len(), 1);
            assert_eq!((p.gaps[0].first, p.gaps[0].last), (3, 3));
        }
        assert!(!segment(1).exists());
        assert!(segment(2).exists() && segment(4).exists());
        assert_eq!(
            spool.read(4, &mut Cursor::default())?.unwrap().bytes,
            [4; 100]
        );
        let retained = fs::metadata(segment(2))?.len() + fs::metadata(segment(4))?.len();
        assert_eq!(spool.unconfirmed_bytes(), retained);
        println!("prefixes=[2,2,1], gap=3, retained=[2,4], unconfirmed_bytes={retained}");
        fs::remove_dir_all(dir)
    }

    #[test]
    fn interrupt_while_pipe_is_waiting_and_replay_from_original_position() -> io::Result<()> {
        #[cfg(unix)]
        let name = format!("pressure-{}", std::process::id());
        #[cfg(windows)]
        let name = format!("rd-S-pressure-{}", std::process::id());
        let dir = std::env::temp_dir().join(name);
        fs::create_dir(&dir)?;
        struct Cleanup(std::path::PathBuf);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }
        let _cleanup = Cleanup(dir.clone());
        let config = dir.join("config");
        fs::write(&config, br#"{"treeUnconfirmedBytes":19}"#)?;
        let tree = TreeRef {
            launch_id: "launch".into(),
            tree_id: "tree".into(),
            tree_generation: 1,
        };
        // Each stream writes a two-byte line, exactly one quota-sized record.
        #[cfg(unix)]
        let mut cli = {
            let mut cmd = Command::new("/bin/sh");
            cmd.arg("-c").arg(
                r#"printf 'a\n'; printf 'b\n' >&2; read -r reply; printf '%s' "$reply" > reply"#,
            );
            cmd
        };
        #[cfg(windows)]
        let mut cli = {
            let node = std::env::var_os("RAWDESK_TEST_NODE").unwrap_or_else(|| "node.exe".into());
            let mut cmd = Command::new(node);
            cmd.arg("-e").arg(r#"const fs = require('node:fs');
                fs.writeSync(1, 'a\n'); fs.writeSync(2, 'b\n');
                require('node:readline').createInterface({ input: process.stdin }).once('line', line => {
                  fs.writeFileSync('reply', line); process.exit(0);
                });"#);
            cmd
        };
        cli.current_dir(&dir);
        let proxy = Proxy::launch(
            address("device-B", "instance-B"),
            tree.clone(),
            &config,
            &dir.join("spool"),
            &dir,
            &mut cli,
            256,
            None,
        )?;
        let engine = proxy.attach(binding(Consumer::Engine, 1))?;
        let host = proxy.attach(binding(Consumer::DriverHost, 1))?;
        let archive = proxy.attach(binding(Consumer::Archive, 1))?;
        let header = ack(&tree, Consumer::Engine, 1, 0).header;
        let round = serde_json::json!({"role":{"deviceId":"device-A","instanceId":"instance-A","worldId":"c","roleId":"r"},
            "attemptId":"attempt","sessionId":"session","roundId":"round","occupancyGeneration":1});
        proxy.set_active_round(Some(serde_json::from_value(round.clone())?))?;
        let wait_until = |check: &dyn Fn() -> io::Result<bool>| -> io::Result<()> {
            let start = std::time::Instant::now();
            while !check()? {
                if start.elapsed().as_secs() >= 10 {
                    return Err(io::ErrorKind::TimedOut.into());
                }
                thread::sleep(std::time::Duration::from_millis(1));
            }
            Ok(())
        };
        wait_until(&|| {
            let snapshot = proxy.output.archive_snapshot(false)?;
            // A second pipe reader can hit the quota before the first seals its record.
            Ok(snapshot.pipe_wait.waits == 1 && !snapshot.segments.is_empty())
        })?;
        let before = proxy.output.archive_snapshot(false)?;
        assert_eq!(
            (
                before.quota_bytes,
                before.pipe_wait.stopped_bytes,
                before.pipe_wait.resumes
            ),
            (19, Some(19), 0)
        );
        assert_eq!((before.segments[0].first, before.segments[0].last), (1, 1));
        let identity = Identity {
            boot_id: "fixture".into(),
            executable_digest: "fixture".into(),
            agent: None,
            proxy: ProcessIdentity {
                pid: std::process::id().into(),
                parent_pid: 1,
                process_group_id: 1,
                started_at_unix_micros: 1,
            },
        };
        let mut control = LocalStream::connect(dir.join("control.sock"))?;
        #[cfg(unix)]
        let timeout = Some(std::time::Duration::from_secs(10));
        #[cfg(unix)]
        control.set_read_timeout(timeout)?;
        let server = proxy.serve_control(
            engine.clone(),
            proxy.endpoints.control.incoming().next().unwrap()?,
            Arc::new(identity),
        );
        let mut replies = BufReader::new(control.try_clone()?);
        let challenge = serde_json::json!({"kind":"tree.challenge","header":header,"tree":tree,"challenge":"nonce"});
        send(&mut control, &challenge)?;
        let report: TreeIdentityReport = read_line(&mut replies, FRAGMENT_BYTES)?.unwrap();
        assert_eq!(
            (report.challenge.as_str(), report.unconfirmed_bytes),
            ("nonce", 19)
        );
        let mut interrupt =
            serde_json::json!({"kind":"tree.interrupt","header":header,"tree":tree,"round":round});
        interrupt["header"]["requestId"] = "while-stopped".into();
        send(&mut control, &interrupt)?;
        let receipt: TreeControlReceipt = read_line(&mut replies, FRAGMENT_BYTES)?.unwrap();
        assert!(matches!(receipt.outcome, Outcome::OsAcknowledged));
        assert_eq!(receipt.header.request_id, "while-stopped");
        assert_eq!(serde_json::to_value(&receipt.round)?, round);
        wait_until(&|| {
            Ok(fs::read_to_string(dir.join("reply"))
                .unwrap_or_default()
                .contains("while-stopped"))
        })?;
        assert_eq!(proxy.output.archive_snapshot(false)?.pipe_wait.resumes, 0);

        // The slow host reconnects at zero with a recoverable gap in its ACK.
        let mut missing = ack(&tree, Consumer::DriverHost, 1, 0);
        missing
            .position
            .gaps
            .push(SequenceGap { first: 1, last: 1 });
        proxy.acknowledge(&host, &missing)?;
        let snapshot = proxy.output.archive_snapshot(false)?;
        assert!(snapshot.gaps.is_empty());
        assert_eq!(snapshot.positions[1].gaps[0].first, 1);
        let mut output = LocalStream::connect(dir.join("output.sock"))?;
        #[cfg(unix)]
        output.set_read_timeout(timeout)?;
        let peer = proxy.endpoints.output.incoming().next().unwrap()?;
        let reader = proxy.clone();
        let output_host = host.clone();
        let pump = thread::spawn(move || reader.serve_output(&output_host, peer));
        send(&mut output, &challenge)?;
        let mut frames = BufReader::new(output);
        let mut payloads = vec![];
        for sequence in 1..=2 {
            let frame: TreeOutput = read_line(&mut frames, FRAGMENT_BYTES)?.unwrap();
            assert_eq!(frame.sequence, sequence);
            payloads.push((
                serde_json::to_value(frame.stream)?
                    .as_str()
                    .unwrap()
                    .to_owned(),
                STANDARD.decode(frame.bytes_base64).unwrap(),
            ));
            for (consumer, link) in [
                (Consumer::Engine, &engine),
                (Consumer::DriverHost, &host),
                (Consumer::Archive, &archive),
            ] {
                let request = ack(&tree, consumer, 1, sequence);
                if matches!(request.position.consumer, Consumer::DriverHost) {
                    proxy.acknowledge(link, &request)?;
                } else {
                    let mut client = LocalStream::connect(dir.join("input-ack.sock"))?;
                    let socket = proxy.endpoints.input_ack.incoming().next().unwrap()?;
                    #[cfg(unix)]
                    client.set_read_timeout(timeout)?;
                    send(&mut client, &request)?;
                    // Keep the request writer open until the applied receipt arrives.
                    let reader = proxy.clone();
                    let owner = link.clone();
                    let server = thread::spawn(move || reader.serve_ack(&owner, socket));
                    let receipt: StreamAck =
                        read_line(&mut BufReader::new(client), FRAGMENT_BYTES)?.unwrap();
                    assert_eq!(
                        serde_json::to_value(receipt)?,
                        serde_json::to_value(request)?
                    );
                    server.join().unwrap()?;
                }
            }
        }
        payloads.sort();
        assert_eq!(
            payloads,
            vec![
                ("stderr".into(), b"b\n".to_vec()),
                ("stdout".into(), b"a\n".to_vec())
            ]
        );
        pump.join().unwrap()?;
        let after = proxy.output.archive_snapshot(true)?;
        assert!(after.pipe_wait.resumed_us.unwrap() >= before.pipe_wait.stopped_us.unwrap());
        assert_eq!(after.pipe_wait.waits, after.pipe_wait.resumes);
        assert!(after
            .positions
            .iter()
            .all(|p| p.contiguous_through == 2 && p.gaps.is_empty()));
        assert!(after.gaps.is_empty() && after.segments.is_empty());
        assert_eq!(proxy.output.unconfirmed_bytes(), 0);
        println!(
            "task-35 {}",
            serde_json::json!({"identity":report,"receipt":receipt,"before":before,"after":after})
        );
        // The two captured EOFs and the reply file precede this single child's exit.
        #[cfg(unix)]
        {
            let mut status = 0;
            let pid = proxy.pipes.pid() as i32;
            assert_eq!(unsafe { libc::waitpid(pid, &mut status, 0) }, pid);
            assert!(libc::WIFEXITED(status) && libc::WEXITSTATUS(status) == 0);
        }
        #[cfg(windows)]
        proxy.pipes.reap_group()?;
        drop(replies);
        drop(control);
        server.join().unwrap()
    }
}
