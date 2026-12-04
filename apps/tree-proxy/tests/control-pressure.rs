use rawdesk_tree_proxy::control::Endpoints;
use std::{
    fs, io,
    io::{Read, Write},
    os::unix::{fs::DirBuilderExt, net::UnixStream},
    path::Path,
};

// Distinct listeners receive the bytes addressed to their respective socket paths.
#[test]
fn control_and_output_are_separately_addressable() -> io::Result<()> {
    let dir = Path::new("/tmp").join(format!("rawdesk-ctrl-{}", std::process::id()));
    fs::DirBuilder::new().mode(0o700).create(&dir)?;
    let result = check_endpoints(&dir);
    fs::remove_dir_all(dir)?;
    result
}

fn check_endpoints(dir: &Path) -> io::Result<()> {
    let endpoints = Endpoints::bind(dir)?;
    let mut output = UnixStream::connect(dir.join("output.sock"))?;
    output.write_all(b"output")?;

    let mut control = UnixStream::connect(dir.join("control.sock"))?;
    control.write_all(b"ctrl24")?;
    let (mut peer, _) = endpoints.control.accept()?;
    let mut bytes = [0; 6];
    peer.read_exact(&mut bytes)?;
    assert_eq!(&bytes, b"ctrl24");
    peer.write_all(&bytes)?;
    control.read_exact(&mut bytes)?;
    assert_eq!(&bytes, b"ctrl24");

    endpoints.output.accept()?.0.read_exact(&mut bytes)?;
    assert_eq!(&bytes, b"output");
    Ok(())
}
