//! yt-dlp's two-operation QuickJS CLI. No JavaScript engine, file service,
//! network listener or plugin API lives here. The host receives bytes only.
use std::env;
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::path::Path;

const LIMIT: usize = 16 * 1024 * 1024;

fn invalid() -> io::Error {
    io::ErrorKind::InvalidInput.into()
}

fn script(root: &Path, filename: &Path) -> io::Result<Vec<u8>> {
    if !root.is_absolute()
        || filename.parent() != Some(root)
        || filename.extension().is_none_or(|s| s != "js")
    {
        return Err(invalid());
    }
    let dir = fs::symlink_metadata(root)?;
    if !dir.is_dir() {
        return Err(invalid());
    }
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
        if dir.mode() & 0o077 != 0 {
            return Err(invalid());
        }
        opts.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
        opts.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = opts.open(filename)?;
    let meta = file.metadata()?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > LIMIT as u64 {
        return Err(invalid());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.nlink() != 1 || meta.uid() != dir.uid() || meta.mode() & 0o077 != 0 {
            return Err(invalid());
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::{fs::MetadataExt, io::AsRawHandle};
        use windows_sys::Win32::Storage::FileSystem::{
            BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_REPARSE_POINT, GetFileInformationByHandle,
        };
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: the file owns this handle throughout the call and info is writable.
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0
            || info.nNumberOfLinks != 1
            || (meta.file_attributes() | dir.file_attributes()) & FILE_ATTRIBUTE_REPARSE_POINT != 0
        {
            return Err(invalid());
        }
    }
    let mut data = Vec::with_capacity(meta.len() as usize);
    file.take(LIMIT as u64 + 1).read_to_end(&mut data)?;
    if data.len() as u64 != meta.len() {
        return Err(invalid());
    }
    Ok(data)
}

#[cfg(unix)]
fn connect(root: &Path) -> io::Result<impl Read + Write> {
    use std::os::unix::net::UnixStream;
    use std::time::Duration;
    let stream = UnixStream::connect(root.join("q.sock"))?;
    stream.set_read_timeout(Some(Duration::from_secs(25)))?;
    stream.set_write_timeout(Some(Duration::from_secs(10)))?;
    Ok(stream)
}

#[cfg(windows)]
fn connect(_root: &Path) -> io::Result<impl Read + Write> {
    use std::os::windows::fs::OpenOptionsExt;
    let id = env::var("MOTRIX_QJS_PIPE").map_err(|_| invalid())?;
    if id.len() != 32 || !id.bytes().all(|v| v.is_ascii_hexdigit()) {
        return Err(invalid());
    }
    OpenOptions::new()
        .read(true)
        .write(true)
        .security_qos_flags(0) // SECURITY_ANONYMOUS: no impersonation by the pipe server.
        .open(format!(r"\\.\pipe\motrix-qjs-{id}"))
}

fn run() -> io::Result<()> {
    let mut args = env::args_os().skip(1);
    let token = env::var("MOTRIX_QJS_TOKEN").map_err(|_| invalid())?;
    if token.len() != 64 || !token.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err(invalid());
    }
    let root = env::var_os("MOTRIX_QJS_DIR").ok_or_else(invalid)?;
    let root = Path::new(&root);
    let mode = args.next().ok_or_else(invalid)?;
    let data = if mode == "--help" {
        Vec::new()
    } else if mode == "--script" {
        let name = args.next().ok_or_else(invalid)?;
        script(root, Path::new(&name))?
    } else {
        return Err(invalid());
    };
    if args.next().is_some() {
        return Err(invalid());
    }
    let mut pipe = connect(root)?;
    pipe.write_all(token.as_bytes())?;
    pipe.write_all(&(data.len() as u32).to_be_bytes())?;
    pipe.write_all(&data)?;
    let mut size = [0; 4];
    pipe.read_exact(&mut size)?;
    let n = u32::from_be_bytes(size) as usize;
    if n > LIMIT {
        return Err(invalid());
    }
    let mut reply = vec![0; n];
    pipe.read_exact(&mut reply)?;
    io::stdout().lock().write_all(&reply)
}

fn main() -> std::process::ExitCode {
    if run().is_err() {
        eprintln!("Motrix QuickJS request failed");
        return std::process::ExitCode::FAILURE;
    }
    std::process::ExitCode::SUCCESS
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_accepts_bounded_private_scripts_in_the_session_root() -> io::Result<()> {
        let root = env::temp_dir().join(format!("motrix-qjs-test-{}", std::process::id()));
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            fs::DirBuilder::new().mode(0o700).create(&root)?;
        }
        #[cfg(windows)]
        fs::create_dir(&root)?;
        let path = root.join("fixture.js");
        let mut opts = OpenOptions::new();
        opts.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&path)?;
        assert!(script(&root, &path).is_err());
        file.write_all(b"print(1)")?;
        assert_eq!(script(&root, &path)?, b"print(1)");
        assert!(script(&root, &root.join("nested/../fixture.js")).is_err());
        assert!(script(&root, Path::new("fixture.js")).is_err());
        assert!(script(&root, &path.with_extension("mjs")).is_err());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(fs::Permissions::from_mode(0o644))?;
            assert!(script(&root, &path).is_err());
            file.set_permissions(fs::Permissions::from_mode(0o600))?;
        }
        file.set_len(LIMIT as u64 + 1)?;
        drop(file);
        assert!(script(&root, &path).is_err());
        fs::remove_file(path)?;
        fs::remove_dir(root)
    }
}
