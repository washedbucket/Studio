//! Just enough ZIP for USDZ packages: reading stored or deflated entries and
//! writing stored entries with their data aligned to 64 bytes, as USDZ asks.

use anyhow::{Context, Result, bail, ensure};
use extras::flate::read::DeflateDecoder;
use std::io::Read;

pub struct Entry {
    pub name: String,
    pub data: Vec<u8>,
}

fn u16_at(b: &[u8], at: usize) -> Result<u16> {
    Ok(u16::from_le_bytes(b.get(at..at + 2).context("the package is truncated")?.try_into()?))
}

fn u32_at(b: &[u8], at: usize) -> Result<u32> {
    Ok(u32::from_le_bytes(b.get(at..at + 4).context("the package is truncated")?.try_into()?))
}

pub fn read(bytes: &[u8]) -> Result<Vec<Entry>> {
    ensure!(bytes.len() >= 22, "the package is not a ZIP file");
    let start = bytes.len().saturating_sub(22 + 65535);
    let end = (start..=bytes.len() - 22)
        .rev()
        .find(|&i| bytes[i..i + 4] == [0x50, 0x4b, 0x05, 0x06])
        .context("the package is not a ZIP file")?;
    let count = u16_at(bytes, end + 10)? as usize;
    let mut at = u32_at(bytes, end + 16)? as usize;
    let mut out = Vec::new();
    let mut total = 0usize;
    for _ in 0..count {
        ensure!(u32_at(bytes, at)? == 0x0201_4b50, "the package directory is damaged");
        let method = u16_at(bytes, at + 10)?;
        let csize = u32_at(bytes, at + 20)? as usize;
        let size = u32_at(bytes, at + 24)? as usize;
        let nlen = u16_at(bytes, at + 28)? as usize;
        let elen = u16_at(bytes, at + 30)? as usize;
        let clen = u16_at(bytes, at + 32)? as usize;
        let local = u32_at(bytes, at + 42)? as usize;
        let name = String::from_utf8_lossy(bytes.get(at + 46..at + 46 + nlen).context("the package is truncated")?)
            .into_owned();
        at += 46 + nlen + elen + clen;
        ensure!(u32_at(bytes, local)? == 0x0403_4b50, "the package has a damaged entry");
        let data_at = local + 30 + u16_at(bytes, local + 26)? as usize + u16_at(bytes, local + 28)? as usize;
        let raw = bytes.get(data_at..data_at + csize).context("the package is truncated")?;
        total += size;
        ensure!(total <= 1 << 30, "the package is too large");
        let data = match method {
            0 => raw.to_vec(),
            8 => {
                let mut v = Vec::with_capacity(size);
                DeflateDecoder::new(raw)
                    .take(size as u64 + 1)
                    .read_to_end(&mut v)
                    .context("a packaged file cannot be unpacked")?;
                v
            }
            other => bail!("the package uses compression method {other}, which is not supported"),
        };
        if !name.ends_with('/') {
            out.push(Entry { name, data });
        }
    }
    Ok(out)
}

/// Writes stored entries; each file's data starts on a 64-byte boundary.
pub fn write(entries: &[(String, Vec<u8>)]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut central = Vec::new();
    for (name, data) in entries {
        let offset = out.len();
        let mut crc = extras::flate::Crc::new();
        crc.update(data);
        let crc = crc.sum();
        let header_len = 30 + name.len();
        let pad = (64 - (offset + header_len + 4) % 64) % 64;
        let extra_len = 4 + pad;
        let mut h = Vec::new();
        h.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
        h.extend_from_slice(&[20, 0, 0, 0, 0, 0, 0, 0, 0x21, 0]);
        h.extend_from_slice(&crc.to_le_bytes());
        h.extend_from_slice(&(data.len() as u32).to_le_bytes());
        h.extend_from_slice(&(data.len() as u32).to_le_bytes());
        h.extend_from_slice(&(name.len() as u16).to_le_bytes());
        h.extend_from_slice(&(extra_len as u16).to_le_bytes());
        h.extend_from_slice(name.as_bytes());
        // A padding extra field (id 0x1986, as Pixar's tools write).
        h.extend_from_slice(&0x1986u16.to_le_bytes());
        h.extend_from_slice(&(pad as u16).to_le_bytes());
        h.extend(std::iter::repeat_n(0u8, pad));
        out.extend_from_slice(&h);
        out.extend_from_slice(data);
        central.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
        central.extend_from_slice(&[20, 0, 20, 0, 0, 0, 0, 0, 0, 0, 0x21, 0]);
        central.extend_from_slice(&crc.to_le_bytes());
        central.extend_from_slice(&(data.len() as u32).to_le_bytes());
        central.extend_from_slice(&(data.len() as u32).to_le_bytes());
        central.extend_from_slice(&(name.len() as u16).to_le_bytes());
        central.extend_from_slice(&[0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
        central.extend_from_slice(&(offset as u32).to_le_bytes());
        central.extend_from_slice(name.as_bytes());
    }
    let cd_at = out.len();
    out.extend_from_slice(&central);
    out.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
    out.extend_from_slice(&[0, 0, 0, 0]);
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    out.extend_from_slice(&(central.len() as u32).to_le_bytes());
    out.extend_from_slice(&(cd_at as u32).to_le_bytes());
    out.extend_from_slice(&[0, 0]);
    out
}

#[cfg(test)]
mod tests {
    #[test]
    fn round_trip_and_alignment() {
        let files =
            vec![("a.usda".to_string(), b"#usda 1.0\n".to_vec()), ("tex/b.png".to_string(), vec![1, 2, 3, 4, 5])];
        let z = super::write(&files);
        let back = super::read(&z).unwrap();
        assert_eq!(back.len(), 2);
        assert_eq!(back[1].name, "tex/b.png");
        assert_eq!(back[1].data, vec![1, 2, 3, 4, 5]);
        let at = z.windows(5).position(|w| w == [1, 2, 3, 4, 5]).unwrap();
        assert_eq!(at % 64, 0);
    }
}
