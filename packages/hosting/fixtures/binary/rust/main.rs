//! Compiled-binary fixture (test code), standard library only: `/health`, `/` (an env value and the artifact's marker
//! file) and `/__log`.
use std::env;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::thread;

fn var(name: &str) -> String {
    env::var(name).unwrap_or_default()
}

/// The values the KVM suite sets need only quote and backslash escaping.
fn quoted(value: &str) -> String {
    format!("\"{}\"", value.replace('\\', "\\\\").replace('"', "\\\""))
}

fn handle(stream: TcpStream, marker: &str) -> std::io::Result<()> {
    let mut reader = BufReader::new(stream);
    let mut request = String::new();
    reader.read_line(&mut request)?;
    let mut header = String::new();
    while reader.read_line(&mut header)? > 2 {
        header.clear();
    }
    let path = request.split(' ').nth(1).unwrap_or("").split('?').next().unwrap_or("");
    let (status, body) = match path {
        "/health" => ("200 OK", "ok".to_string()),
        "/__log" => {
            println!("secret-in-log: {}", var("FIXTURE_SECRET"));
            ("200 OK", "logged".to_string())
        }
        "/" => (
            "200 OK",
            format!(
                "{{\"marker\":{},\"lang\":\"rust\",\"env\":{},\"database\":{}}}",
                quoted(marker),
                quoted(&var("FIXTURE_GREETING")),
                quoted(&var("DATABASE_URL"))
            ),
        ),
        _ => ("404 Not Found", "not found".to_string()),
    };
    write!(
        reader.get_mut(),
        "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
}

fn main() -> std::io::Result<()> {
    let marker = fs::read_to_string("marker.txt")?.trim().to_string(); // relative to the working directory
    let listener = TcpListener::bind(format!("{}:{}", var("HOST"), var("PORT")))?;
    for stream in listener.incoming() {
        let (stream, marker) = (stream?, marker.clone());
        thread::spawn(move || {
            let _ = handle(stream, &marker);
        });
    }
    Ok(())
}
