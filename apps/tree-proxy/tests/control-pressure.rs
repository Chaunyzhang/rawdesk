use rawdesk_tree_proxy::{control::Endpoints, platform::LocalStream};
#[cfg(unix)]
use std::os::unix::fs::DirBuilderExt;
use std::{
    fs, io,
    io::{Read, Write},
    path::Path,
};

// Distinct listeners receive the bytes addressed to their respective socket paths.
#[test]
fn control_and_output_are_separately_addressable() -> io::Result<()> {
    #[cfg(unix)]
    let parent = Path::new("/tmp").to_path_buf();
    #[cfg(windows)]
    let parent = std::env::temp_dir();
    let dir = parent.join(format!("rd-S-control-{}", std::process::id()));
    #[cfg(unix)]
    fs::DirBuilder::new().mode(0o700).create(&dir)?;
    #[cfg(windows)]
    fs::create_dir(&dir)?;
    let result = check_endpoints(&dir);
    fs::remove_dir_all(dir)?;
    result
}

fn check_endpoints(dir: &Path) -> io::Result<()> {
    let endpoints = Endpoints::bind(dir)?;
    let mut output = LocalStream::connect(dir.join("output.sock"))?;
    output.write_all(b"output")?;

    let mut control = LocalStream::connect(dir.join("control.sock"))?;
    control.write_all(b"ctrl24")?;
    let mut peer = endpoints.control.incoming().next().unwrap()?;
    let mut bytes = [0; 6];
    peer.read_exact(&mut bytes)?;
    assert_eq!(&bytes, b"ctrl24");
    peer.write_all(&bytes)?;
    control.read_exact(&mut bytes)?;
    assert_eq!(&bytes, b"ctrl24");

    endpoints
        .output
        .incoming()
        .next()
        .unwrap()?
        .read_exact(&mut bytes)?;
    assert_eq!(&bytes, b"output");
    Ok(())
}
