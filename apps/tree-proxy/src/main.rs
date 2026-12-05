// The supervisor supplies bootstrap data before exec. Authenticate each local socket
// against the kernel peer PID before handing its descriptor to the pipe owner.
use rawdesk_tree_proxy::{
    base::InstanceAddress,
    control::{Binding, Connection, Identity, Proxy},
    spool::mcp::Endpoint,
    tree::{Consumer, FrameHeader, McpReply, ProcessIdentity, RoundRef, StreamAck, TreeRef},
};
use serde::Deserialize;
use std::{
    collections::HashMap,
    env, fs,
    io::{self, BufRead, BufReader, Write},
    os::{
        fd::AsRawFd,
        unix::net::{UnixListener, UnixStream},
    },
    path::PathBuf,
    process::Command,
    sync::{mpsc, Arc, Mutex, OnceLock, RwLock},
    thread,
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Launch {
    local: InstanceAddress,
    header: FrameHeader,
    tree: TreeRef,
    round: RoundRef,
    supervisor_pid: i32,
    host_pid: i32,
    #[serde(default)]
    shared_host: bool,
    engine_pid: i32,
    sockets: PathBuf,
    spool: PathBuf,
    config_file: PathBuf,
    identity_program: PathBuf,
    command: PathBuf,
    args: Vec<String>,
    cwd: PathBuf,
    env: HashMap<String, String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Boundary {
    header: FrameHeader,
    tree: TreeRef,
    round: Option<RoundRef>,
    seal: Option<bool>,
    retire: Option<bool>,
    finish: Option<bool>,
    host_pid: Option<i32>,
    host_generation: Option<i64>,
}

impl Boundary {
    fn receive(socket: &UnixStream, expected: &FrameHeader, tree: &TreeRef) -> io::Result<Self> {
        use std::io::{BufRead, BufReader};
        let mut line = String::new();
        BufReader::new(socket).read_line(&mut line)?;
        let request: Self = serde_json::from_str(&line)?;
        let h = &request.header;
        if h.protocol_major != 1
            || h.request_id.is_empty()
            || h.engine_launch_id != expected.engine_launch_id
            || h.connection_generation != expected.connection_generation
            || h.sender.device_id != expected.sender.device_id
            || h.sender.instance_id != expected.sender.instance_id
            || h.receiver.device_id != expected.receiver.device_id
            || h.receiver.instance_id != expected.receiver.instance_id
            || request.tree.launch_id != tree.launch_id
            || request.tree.tree_id != tree.tree_id
            || request.tree.tree_generation != tree.tree_generation
        {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "wrong tree connection",
            ));
        }
        Ok(request)
    }
}

fn peer_pid(socket: &UnixStream) -> io::Result<i32> {
    let mut pid: libc::pid_t = 0;
    let mut len = size_of_val(&pid) as libc::socklen_t;
    let status = unsafe {
        libc::getsockopt(
            socket.as_raw_fd(),
            libc::SOL_LOCAL,
            libc::LOCAL_PEERPID,
            (&mut pid as *mut libc::pid_t).cast(),
            &mut len,
        )
    };
    if status != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(pid)
}

fn listen(listener: UnixListener, serve: impl Fn(i32, UnixStream) + Send + Sync + 'static) {
    let serve = Arc::new(serve);
    thread::spawn(move || {
        for socket in listener.incoming().flatten() {
            if let Ok(pid) = peer_pid(&socket) {
                let serve = serve.clone();
                thread::spawn(move || serve(pid, socket));
            }
        }
    });
}

fn output(command: &mut Command) -> io::Result<String> {
    let output = command.output()?;
    if !output.status.success() {
        return Err(io::Error::other("identity probe failed"));
    }
    String::from_utf8(output.stdout).map_err(io::Error::other)
}

fn serve_mcp(endpoint: &Arc<Endpoint>, binding: Binding, socket: UnixStream) -> io::Result<()> {
    let is_engine = matches!(binding.consumer, Consumer::Engine);
    let mut replay = endpoint.attach(binding)?;
    let mut writer = socket.try_clone()?;
    let mut lines = BufReader::new(socket).lines();
    if is_engine {
        writeln!(writer, "{}", endpoint.url())?;
    }
    loop {
        let request = replay.next_request()?;
        if is_engine {
            serde_json::to_writer(&mut writer, &request)?;
            writeln!(writer)?;
            let reply: McpReply = serde_json::from_str(
                &lines
                    .next()
                    .ok_or_else(|| io::Error::other("engine closed"))??,
            )?;
            replay.reply(&reply)?;
        } else {
            // The local archive reader opens the already sealed segment on disk.
            writeln!(writer, "{}", request.sequence)?;
        }
        let ack: StreamAck = serde_json::from_str(
            &lines
                .next()
                .ok_or_else(|| io::Error::other("consumer closed"))??,
        )?;
        replay.acknowledge(&ack)?;
    }
}

// Register before spawning. The kernel notification follows this process identity,
// including a host killed before it could open its first pipe.
fn watch_exit(pid: i32) -> io::Result<std::os::fd::OwnedFd> {
    use std::os::fd::{FromRawFd, OwnedFd};
    let fd = unsafe { libc::kqueue() };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    let queue = unsafe { OwnedFd::from_raw_fd(fd) };
    let event = libc::kevent {
        ident: pid as _,
        filter: libc::EVFILT_PROC,
        flags: libc::EV_ADD | libc::EV_ONESHOT,
        fflags: libc::NOTE_EXIT,
        data: 0,
        udata: std::ptr::null_mut(),
    };
    if unsafe { libc::kevent(fd, &event, 1, std::ptr::null_mut(), 0, std::ptr::null()) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(queue)
}

// Keep the kernel exit notification with the PID. A later process reusing the
// same number cannot connect as this host even when the supervisor is offline.
struct Host {
    pid: i32,
    exit: std::os::fd::OwnedFd,
    header: FrameHeader,
    link: Connection,
    retiring: bool,
}

fn exited(exit: &std::os::fd::OwnedFd, timeout: i32) -> io::Result<bool> {
    let mut poll = libc::pollfd {
        fd: exit.as_raw_fd(),
        events: libc::POLLIN,
        revents: 0,
    };
    loop {
        let count = unsafe { libc::poll(&mut poll, 1, timeout) };
        if count >= 0 {
            return Ok(count > 0);
        }
        let error = io::Error::last_os_error();
        if error.kind() != io::ErrorKind::Interrupted {
            return Err(error);
        }
    }
}

fn running(exit: &std::os::fd::OwnedFd) -> bool {
    matches!(exited(exit, 0), Ok(false))
}

struct Peer {
    pid: i32,
    exit: std::os::fd::OwnedFd,
}

impl Peer {
    fn new(pid: i32) -> io::Result<Self> {
        Ok(Self {
            pid,
            exit: watch_exit(pid)?,
        })
    }

    fn matches(&self, pid: i32) -> bool {
        self.pid == pid && running(&self.exit)
    }
}

struct Controller {
    guardian: Peer,
    engine: Peer,
    header: FrameHeader,
    control: Connection,
    archive: Connection,
    mcp_generation: i64,
}

fn binding(header: &FrameHeader, consumer: Consumer) -> Binding {
    Binding {
        consumer,
        peer: InstanceAddress {
            device_id: header.sender.device_id.clone(),
            instance_id: header.sender.instance_id.clone(),
        },
        engine_launch_id: header.engine_launch_id.clone(),
        connection_generation: header.connection_generation,
    }
}

impl Controller {
    fn new(proxy: &Proxy, guardian: Peer, engine: Peer, header: FrameHeader) -> io::Result<Self> {
        let control = proxy.attach(binding(&header, Consumer::Engine))?;
        let archive = proxy.attach(binding(&header, Consumer::Archive))?;
        Ok(Self {
            guardian,
            engine,
            control,
            archive,
            mcp_generation: header.connection_generation,
            header,
        })
    }

    fn header_for(&self, pid: i32) -> Option<FrameHeader> {
        (self.guardian.matches(pid) || self.engine.matches(pid)).then(|| self.header.clone())
    }
}

impl Host {
    fn connection(&self, pid: i32) -> Option<Connection> {
        (pid == self.pid && running(&self.exit)).then(|| self.link.clone())
    }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let launch: Launch = serde_json::from_str(&env::var("RAWDESK_TREE_LAUNCH")?)?;
    let seat = (launch.round.role.clone(), launch.round.occupancy_generation);
    let host_exit = watch_exit(launch.host_pid)?;
    let guardian = Peer::new(launch.supervisor_pid)?;
    let original_engine = Peer::new(launch.engine_pid)?;
    let mut cli = Command::new(&launch.command);
    cli.args(&launch.args)
        .current_dir(&launch.cwd)
        .env_clear()
        .envs(&launch.env);
    let proxy = Proxy::start(
        launch.local.clone(),
        launch.tree.clone(),
        &launch.config_file,
        &launch.spool,
        &launch.sockets,
        &mut cli,
    )?;
    proxy.set_active_round(Some(launch.round))?;
    let processes: Vec<ProcessIdentity> =
        serde_json::from_str(&output(&mut Command::new(launch.identity_program))?)?;
    let identity_of = |pid| {
        processes
            .iter()
            .find(|p| p.pid == i64::from(pid))
            .cloned()
            .ok_or_else(|| io::Error::other("missing kernel process identity"))
    };
    let identity = Arc::new(Identity {
        boot_id: output(Command::new("/usr/sbin/sysctl").args(["-n", "kern.bootsessionuuid"]))?
            .trim()
            .into(),
        executable_digest: output(
            Command::new("/usr/bin/shasum")
                .args(["-a", "256"])
                .arg(env::current_exe()?),
        )?
        .split_whitespace()
        .next()
        .ok_or("missing digest")?
        .into(),
        proxy: identity_of(std::process::id())?,
        agent: Some(identity_of(proxy.pipes.pid())?),
    });
    let controller = Arc::new(RwLock::new(Controller::new(
        &proxy,
        guardian,
        original_engine,
        launch.header.clone(),
    )?));
    let endpoint = Endpoint::bind(&proxy.output, launch.local.clone())?;
    // The guardian configures the candidate CLI before its engine connects.
    // Reading its URL does not acquire a stream or advance a consumer generation.
    let address = endpoint.url();
    let address_owner = controller.clone();
    listen(
        UnixListener::bind(launch.sockets.join("m-url.sock"))?,
        move |pid, mut socket| {
            if address_owner.read().unwrap().guardian.matches(pid) {
                let _ = writeln!(socket, "{address}");
            }
        },
    );
    let http = endpoint.clone();
    thread::spawn(move || while http.accept().is_ok() {});
    for (name, consumer) in [
        ("m-engine.sock", Consumer::Engine),
        ("m-archive.sock", Consumer::Archive),
    ] {
        let listener = UnixListener::bind(launch.sockets.join(name))?;
        let service = endpoint.clone();
        let owners = controller.clone();
        listen(listener, move |pid, mut socket| {
            let mut owners = owners.write().unwrap();
            let mut link = binding(&owners.header, consumer.clone());
            if owners.guardian.matches(pid) {
                owners.mcp_generation += 1;
                link.connection_generation = owners.mcp_generation;
                if writeln!(&mut socket, "{}", link.connection_generation).is_err() {
                    return;
                }
            } else if !owners.engine.matches(pid) {
                return;
            }
            drop(owners);
            let _ = serve_mcp(&service, link, socket);
        });
    }
    let host = Arc::new(Mutex::new(Host {
        pid: launch.host_pid,
        exit: host_exit,
        header: launch.header.clone(),
        link: proxy.attach(binding(&launch.header, Consumer::DriverHost))?,
        retiring: false,
    }));
    let driver = host.clone();
    let p = proxy.clone();
    let tree = launch.tree.clone();
    let bind_guardian = controller.clone();
    listen(
        UnixListener::bind(launch.sockets.join("host.sock"))?,
        move |pid, mut socket| {
            let owners = bind_guardian.read().unwrap();
            if !owners.guardian.matches(pid) {
                return;
            }
            let replace = || -> io::Result<()> {
                let request = Boundary::receive(&socket, &owners.header, &tree)?;
                let (Some(pid), Some(generation)) = (request.host_pid, request.host_generation)
                else {
                    return Err(io::Error::other("missing host binding"));
                };
                let mut owner = driver.lock().unwrap();
                if owner.retiring {
                    return Err(io::Error::other("tree is retiring"));
                }
                if generation == owner.header.connection_generation
                    && owner.connection(pid).is_some()
                {
                    return Ok(());
                }
                if pid <= 0 || Some(generation) != owner.header.connection_generation.checked_add(1)
                {
                    return Err(io::Error::other("invalid replacement host generation"));
                }
                let exit = watch_exit(pid)?;
                let mut header = owners.header.clone();
                header.connection_generation = generation;
                let link = p.attach(binding(&header, Consumer::DriverHost))?;
                *owner = Host {
                    pid,
                    exit,
                    header,
                    link,
                    retiring: false,
                };
                Ok(())
            };
            if replace().is_ok() {
                let _ = socket.write_all(b"ok");
            }
        },
    );

    let control = proxy.endpoints.control.try_clone()?;
    let output = proxy.endpoints.output.try_clone()?;
    let input = proxy.endpoints.input_ack.try_clone()?;
    let p = proxy.clone();
    let driver = host.clone();
    listen(output, move |pid, socket| {
        let peer = driver.lock().unwrap().connection(pid);
        if let Some(peer) = peer {
            let _ = p.serve_output(&peer, socket);
        }
    });
    let p = proxy.clone();
    let driver = host.clone();
    listen(input, move |pid, socket| {
        let peer = driver.lock().unwrap().connection(pid);
        if let Some(peer) = peer {
            let _ = p.serve_input(&peer, socket);
        }
    });
    for (name, archive) in [("archive.sock", true), ("engine.sock", false)] {
        let listener = UnixListener::bind(launch.sockets.join(name))?;
        let p = proxy.clone();
        let owners = controller.clone();
        listen(listener, move |pid, socket| {
            let peer = {
                let current = owners.read().unwrap();
                current.header_for(pid).map(|_| {
                    if archive {
                        current.archive.clone()
                    } else {
                        current.control.clone()
                    }
                })
            };
            if let Some(peer) = peer {
                let _ = p.serve_input(&peer, socket);
            }
        });
    }
    let rounds = UnixListener::bind(launch.sockets.join("round.sock"))?;
    let p = proxy.clone();
    let tree = launch.tree.clone();
    let round_guardian = controller.clone();
    listen(rounds, move |pid, mut socket| {
        let current = round_guardian.read().unwrap();
        if !current.guardian.matches(pid) {
            return;
        }
        if let Ok(Boundary {
            round: Some(round), ..
        }) = Boundary::receive(&socket, &current.header, &tree)
        {
            if p.set_active_round(Some(round)).is_ok() {
                let _ = std::io::Write::write_all(&mut socket, b"ok");
            }
        }
    });
    // The fixed instance listener and the registered engine listener identify both
    // endpoints through LOCAL_PEERPID. Rebinding never touches the host's pipes.
    let p = proxy.clone();
    let owners = controller.clone();
    let driver = host.clone();
    let tree = launch.tree.clone();
    let services = launch
        .sockets
        .parent()
        .ok_or("missing instance socket directory")?
        .to_owned();
    let guardian_socket = services.join("s.sock");
    let register = UnixListener::bind(launch.sockets.join("register.sock"))?;
    listen(register, move |pid, mut socket| {
        let register = || -> io::Result<i32> {
            let mut line = String::new();
            BufReader::new(&socket).read_line(&mut line)?;
            let request: Boundary = serde_json::from_str(&line)?;
            let next = request.header;
            let mut owners = owners.write().unwrap();
            let old = &owners.header;
            if !rawdesk_tree_proxy::same_tree(&request.tree, &tree)
                || next.protocol_major != 1
                || next.request_id.is_empty()
                || next.sender.device_id != old.sender.device_id
                || next.sender.instance_id != old.sender.instance_id
                || next.receiver.device_id != old.receiver.device_id
                || next.receiver.instance_id != old.receiver.instance_id
                || !next
                    .engine_launch_id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
                || peer_pid(&UnixStream::connect(services.join("s.sock"))?)? != pid
            {
                return Err(io::ErrorKind::PermissionDenied.into());
            }
            let engine_pid = peer_pid(&UnixStream::connect(
                services.join(format!("e-{}.sock", next.engine_launch_id)),
            )?)?;
            if !owners.guardian.matches(pid)
                || !owners.engine.matches(engine_pid)
                || old.connection_generation != next.connection_generation
                || old.engine_launch_id != next.engine_launch_id
            {
                if running(&owners.guardian.exit) && !owners.guardian.matches(pid)
                    || next.connection_generation <= old.connection_generation
                {
                    return Err(io::ErrorKind::PermissionDenied.into());
                }
                *owners = Controller::new(&p, Peer::new(pid)?, Peer::new(engine_pid)?, next)?;
            }
            let driver = driver.lock().unwrap();
            Ok(if running(&driver.exit) { driver.pid } else { 0 })
        };
        if let Ok(host_pid) = register() {
            let _ = writeln!(socket, "{host_pid}");
        }
    });
    let seals = UnixListener::bind(launch.sockets.join("seal.sock"))?;
    let p = proxy.clone();
    let (retire, retired) = mpsc::channel();
    let finish = OnceLock::new();
    let release = retire.clone();
    let release_tree = launch.tree.clone();
    let release_driver = host.clone();
    let release_proxy = proxy.clone();
    let release_controller = controller.clone();
    let release_socket = UnixListener::bind(launch.sockets.join("release.sock"))?;
    listen(release_socket, move |pid, mut socket| {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Release {
            tree: TreeRef,
            role: rawdesk_tree_proxy::tree::RoleAddress,
            occupancy_generation: i64,
        }
        let close = || -> io::Result<()> {
            let owner = release_controller.read().unwrap();
            if !owner.guardian.matches(pid)
                && (running(&owner.guardian.exit)
                    || peer_pid(&UnixStream::connect(&guardian_socket)?)? != pid)
            {
                return Err(io::ErrorKind::PermissionDenied.into());
            }
            drop(owner);
            let mut line = String::new();
            BufReader::new(&socket).read_line(&mut line)?;
            let close: Release = serde_json::from_str(&line)?;
            if !rawdesk_tree_proxy::same_tree(&release_tree, &close.tree)
                || serde_json::to_value(&close.role)? != serde_json::to_value(&seat.0)?
                || close.occupancy_generation != seat.1
            {
                return Err(io::ErrorKind::PermissionDenied.into());
            }
            release_proxy.pipes.reap_group()?;
            let mut driver = release_driver.lock().unwrap();
            driver.retiring = true;
            if !launch.shared_host && driver.pid == launch.host_pid && running(&driver.exit) {
                if unsafe { libc::kill(driver.pid, libc::SIGTERM) } < 0 {
                    let error = io::Error::last_os_error();
                    if error.raw_os_error() != Some(libc::ESRCH) {
                        return Err(error);
                    }
                }
                exited(&driver.exit, -1)?;
            }
            Ok(())
        };
        if close().is_ok() {
            let _ = socket.write_all(b"ok");
            let _ = release.send(Ok(()));
        }
    });
    let seal_guardian = controller.clone();
    listen(seals, move |pid, mut socket| {
        // A replacement has its own driver generation. Never accept a retire
        // from the previous host, including one still alive after rebind.
        let expected = {
            let owner = host.lock().unwrap();
            owner.connection(pid).map(|_| owner.header.clone())
        };
        if let Some(expected) = expected {
            if let Ok(Boundary {
                retire: Some(true), ..
            }) = Boundary::receive(&socket, &expected, &launch.tree)
            {
                let mut owner = host.lock().unwrap();
                if owner.header.connection_generation != expected.connection_generation
                    || owner.connection(pid).is_none()
                    || finish.get().is_none()
                    || !p.pipes.capture.is_finished()
                    || p.output.unconfirmed_bytes() != 0
                    || p.output
                        .positions()
                        .iter()
                        .any(|position| !position.gaps.is_empty())
                {
                    return;
                }
                let wait_for = if !owner.retiring && !launch.shared_host {
                    let Ok(exit) = owner.exit.try_clone() else {
                        return;
                    };
                    owner.retiring = true;
                    Some(exit)
                } else {
                    None
                };
                drop(owner);
                let _ = socket.write_all(b"ok");
                drop(socket);
                if launch.shared_host {
                    let _ = retire.send(Ok(()));
                } else if let Some(exit) = wait_for {
                    let _ = retire.send(exited(&exit, -1).map(|_| ()));
                }
            }
            return;
        }
        let (expected, is_guardian) = {
            let current = seal_guardian.read().unwrap();
            let Some(header) = current.header_for(pid) else {
                return;
            };
            (header, current.guardian.matches(pid))
        };
        let snapshot = || -> io::Result<serde_json::Value> {
            let request = Boundary::receive(&socket, &expected, &launch.tree)?;
            if request.finish == Some(true) {
                if !is_guardian {
                    return Err(io::ErrorKind::PermissionDenied.into());
                }
                p.pipes.reap_group()?;
                let _ = finish.set(());
                while !p.pipes.capture.is_finished() {
                    thread::park_timeout(std::time::Duration::from_millis(10));
                }
            }
            Ok(serde_json::to_value(
                p.output.archive_snapshot(request.seal.unwrap_or(true))?,
            )?)
        };
        if let Ok(value) = snapshot() {
            let _ = serde_json::to_writer(&mut socket, &value);
        }
    });
    let p = proxy.clone();
    listen(control, move |pid, socket| {
        let current = controller.read().unwrap();
        if current.guardian.matches(pid) {
            p.serve_control(current.control.clone(), socket, identity.clone());
        }
    });
    fs::write(launch.sockets.join("ready"), [])?;
    // A normal retirement waits for the bound host. An explicit seat release
    // also completes when that host is a pool shared with other trees.
    retired.recv()??;
    Ok(())
}
