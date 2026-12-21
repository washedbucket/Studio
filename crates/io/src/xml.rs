//! A small XML reader for Collada and X3D: elements, attributes and text.
//! Comments, processing instructions and DOCTYPE are skipped; CDATA is text.

use anyhow::{Result, bail, ensure};

#[derive(Debug, Default, Clone)]
pub struct Element {
    pub name: String,
    pub attrs: Vec<(String, String)>,
    pub children: Vec<Element>,
    pub text: String,
}

const MAX_DEPTH: usize = 256;

impl Element {
    /// Local name without a namespace prefix.
    pub fn local(&self) -> &str {
        self.name.rsplit(':').next().unwrap_or(&self.name)
    }

    pub fn attr(&self, name: &str) -> Option<&str> {
        self.attrs.iter().find(|(k, _)| k == name || k.rsplit(':').next() == Some(name)).map(|(_, v)| v.as_str())
    }

    pub fn child(&self, name: &str) -> Option<&Element> {
        self.children.iter().find(|c| c.local() == name)
    }

    pub fn all<'a>(&'a self, name: &'a str) -> impl Iterator<Item = &'a Element> + 'a {
        self.children.iter().filter(move |c| c.local() == name)
    }

    /// Path of child names, e.g. `["profile_COMMON", "technique"]`.
    pub fn at(&self, path: &[&str]) -> Option<&Element> {
        let mut e = self;
        for p in path {
            e = e.child(p)?;
        }
        Some(e)
    }

    /// Every descendant with this name, depth first.
    pub fn descendants<'a>(&'a self, name: &str, out: &mut Vec<&'a Element>) {
        for c in &self.children {
            if c.local() == name {
                out.push(c);
            }
            c.descendants(name, out);
        }
    }

    pub fn floats(&self) -> Vec<f32> {
        numbers(&self.text)
    }
}

pub fn numbers(text: &str) -> Vec<f32> {
    text.split(|c: char| c.is_whitespace() || c == ',')
        .filter(|s| !s.is_empty())
        .filter_map(|s| s.parse::<f32>().ok())
        .filter(|v| v.is_finite())
        .collect()
}

pub fn ints(text: &str) -> Vec<i64> {
    text.split(|c: char| c.is_whitespace() || c == ',')
        .filter(|s| !s.is_empty())
        .filter_map(|s| s.parse::<i64>().ok().or_else(|| s.parse::<f64>().ok().map(|v| v as i64)))
        .collect()
}

fn unescape(s: &str) -> String {
    if !s.contains('&') {
        return s.to_string();
    }
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(i) = rest.find('&') {
        out.push_str(&rest[..i]);
        rest = &rest[i..];
        let Some(end) = rest.find(';').filter(|&e| e < 12) else {
            out.push('&');
            rest = &rest[1..];
            continue;
        };
        let entity = &rest[1..end];
        let ch = match entity {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" => Some('\''),
            e if e.starts_with("#x") || e.starts_with("#X") => {
                u32::from_str_radix(&e[2..], 16).ok().and_then(char::from_u32)
            }
            e if e.starts_with('#') => e[1..].parse().ok().and_then(char::from_u32),
            _ => None,
        };
        match ch {
            Some(c) => {
                out.push(c);
                rest = &rest[end + 1..];
            }
            None => {
                out.push('&');
                rest = &rest[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

pub fn parse(bytes: &[u8]) -> Result<Element> {
    let text = String::from_utf8_lossy(bytes);
    let s = text.as_ref();
    let b = s.as_bytes();
    let mut stack: Vec<Element> = vec![Element { name: "#document".into(), ..Default::default() }];
    let mut i = 0;
    while i < b.len() {
        if b[i] != b'<' {
            let end = s[i..].find('<').map_or(b.len(), |k| i + k);
            let t = &s[i..end];
            if !t.trim().is_empty() {
                let top = stack.last_mut().unwrap();
                top.text.push_str(&unescape(t));
            }
            i = end;
            continue;
        }
        let rest = &s[i..];
        if rest.starts_with("<!--") {
            i += rest.find("-->").map_or(rest.len(), |k| k + 3);
        } else if rest.starts_with("<![CDATA[") {
            let end = rest.find("]]>").unwrap_or(rest.len());
            stack.last_mut().unwrap().text.push_str(&rest[9..end.max(9)]);
            i += (end + 3).min(rest.len());
        } else if rest.starts_with("<?") {
            i += rest.find("?>").map_or(rest.len(), |k| k + 2);
        } else if rest.starts_with("<!") {
            // DOCTYPE, possibly with an internal subset in brackets.
            let mut depth = 0;
            let mut k = 0;
            for (j, c) in rest.char_indices() {
                match c {
                    '[' => depth += 1,
                    ']' => depth -= 1,
                    '>' if depth <= 0 => {
                        k = j + 1;
                        break;
                    }
                    _ => {}
                }
            }
            i += if k == 0 { rest.len() } else { k };
        } else if rest.starts_with("</") {
            let end = rest.find('>').unwrap_or(rest.len());
            let name = rest[2..end].trim();
            ensure!(stack.len() > 1, "the XML closes {name} that was never opened");
            let done = stack.pop().unwrap();
            if done.local() != name.rsplit(':').next().unwrap_or(name) {
                bail!("the XML closes {name} but {} is open", done.name);
            }
            stack.last_mut().unwrap().children.push(done);
            i += end + 1;
        } else {
            // Start tag: name, attributes, maybe self-closing.
            let mut j = 1;
            let rb = rest.as_bytes();
            while j < rb.len() && !rb[j].is_ascii_whitespace() && rb[j] != b'>' && rb[j] != b'/' {
                j += 1;
            }
            let mut el = Element { name: rest[1..j].to_string(), ..Default::default() };
            ensure!(!el.name.is_empty(), "the XML has an empty tag");
            let mut closed = false;
            loop {
                while j < rb.len() && rb[j].is_ascii_whitespace() {
                    j += 1;
                }
                ensure!(j < rb.len(), "the XML ends inside a tag");
                if rb[j] == b'>' {
                    j += 1;
                    break;
                }
                if rb[j] == b'/' {
                    closed = true;
                    j += 1;
                    continue;
                }
                let k0 = j;
                while j < rb.len() && rb[j] != b'=' && !rb[j].is_ascii_whitespace() && rb[j] != b'>' && rb[j] != b'/' {
                    j += 1;
                }
                let key = rest[k0..j].to_string();
                while j < rb.len() && rb[j].is_ascii_whitespace() {
                    j += 1;
                }
                if j < rb.len() && rb[j] == b'=' {
                    j += 1;
                    while j < rb.len() && rb[j].is_ascii_whitespace() {
                        j += 1;
                    }
                    ensure!(j < rb.len(), "the XML ends inside an attribute");
                    let q = rb[j];
                    if q == b'"' || q == b'\'' {
                        let end = rest[j + 1..].find(q as char).map(|e| j + 1 + e).unwrap_or(rb.len());
                        el.attrs.push((key, unescape(&rest[j + 1..end])));
                        j = (end + 1).min(rb.len());
                    } else {
                        let v0 = j;
                        while j < rb.len() && !rb[j].is_ascii_whitespace() && rb[j] != b'>' {
                            j += 1;
                        }
                        el.attrs.push((key, unescape(&rest[v0..j])));
                    }
                } else if !key.is_empty() {
                    el.attrs.push((key, String::new()));
                }
            }
            i += j;
            if closed {
                stack.last_mut().unwrap().children.push(el);
            } else {
                ensure!(stack.len() < MAX_DEPTH, "the XML is nested too deeply");
                stack.push(el);
            }
        }
    }
    // Close anything left open (tolerate truncated files).
    while stack.len() > 1 {
        let done = stack.pop().unwrap();
        stack.last_mut().unwrap().children.push(done);
    }
    let mut doc = stack.pop().unwrap();
    ensure!(!doc.children.is_empty(), "the file has no XML content");
    Ok(doc.children.remove(0))
}

#[cfg(test)]
mod tests {
    #[test]
    fn parses_elements_attributes_and_text() {
        let doc =
            super::parse(br#"<?xml version="1.0"?><!-- c --><a x="1 &amp; 2"><b>3 4</b><c/><d:e y='z'/></a>"#).unwrap();
        assert_eq!(doc.name, "a");
        assert_eq!(doc.attr("x"), Some("1 & 2"));
        assert_eq!(doc.child("b").unwrap().floats(), vec![3.0, 4.0]);
        assert!(doc.child("c").is_some());
        assert_eq!(doc.child("e").unwrap().attr("y"), Some("z"));
    }
}
