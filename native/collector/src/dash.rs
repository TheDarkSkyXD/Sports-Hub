use napi::{Error, Result};
use napi_derive::napi;
use regex::{RegexSet, RegexSetBuilder};
use roxmltree::{Document, Node, ParsingOptions};
use std::collections::HashSet;
use url::Url;

const TEMPLATE_FIELDS: [&str; 3] = ["media", "initialization", "index"];
const BAD_TEMPLATE: &str = "Unsupported DASH template";
const BAD_DOCUMENT: &str = "Invalid DASH document";

fn resolve(base: &Url, value: &str) -> Result<Url> {
    base.join(value)
        .ok()
        .filter(|url| {
            url.scheme() == "https"
                && url.username().is_empty()
                && url.password().is_none()
                && url.fragment().is_none()
        })
        .ok_or_else(|| Error::from_reason("Unsupported DASH reference"))
}

#[derive(Default)]
struct References {
    manifests: HashSet<String>,
    segments: HashSet<String>,
    templates: HashSet<String>,
    count: usize,
    bytes: usize,
}

impl References {
    fn add(
        &mut self,
        url: Url,
        representation: Option<Node<'_, '_>>,
        manifest: bool,
    ) -> Result<()> {
        self.count += 1;
        self.bytes += url.as_str().len();
        if self.count > 2048 || self.bytes > 4 * 1024 * 1024 {
            return Err(Error::from_reason("DASH reference limit exceeded"));
        }
        let mut rest = url.as_str();
        let mut literal = String::new();
        let mut pattern = String::new();
        let mut numeric = HashSet::new();
        while let Some((text, token)) = rest.split_once('$') {
            literal.push_str(text);
            let (variable, tail) = token
                .split_once('$')
                .ok_or_else(|| Error::from_reason(BAD_TEMPLATE))?;
            rest = tail;
            if variable.is_empty() {
                literal.push('$');
                continue;
            }
            let (name, width) = match variable.split_once("%0") {
                None => (variable, None),
                Some((name, format)) => {
                    let width = format
                        .strip_suffix('d')
                        .filter(|s| !s.starts_with('0') && s.bytes().all(|c| c.is_ascii_digit()))
                        .and_then(|s| s.parse::<usize>().ok())
                        .filter(|n| (1..=20).contains(n))
                        .ok_or_else(|| Error::from_reason(BAD_TEMPLATE))?;
                    (name, Some(width))
                }
            };
            match name {
                "RepresentationID" | "Bandwidth" => {
                    let field = if name == "RepresentationID" {
                        "id"
                    } else {
                        "bandwidth"
                    };
                    let value = representation
                        .and_then(|node| node.attribute(field))
                        .filter(|v| !v.is_empty() && v.len() <= 4096)
                        .ok_or_else(|| Error::from_reason(BAD_TEMPLATE))?;
                    self.bytes += value.len();
                    if self.bytes > 4 * 1024 * 1024 {
                        return Err(Error::from_reason("DASH reference limit exceeded"));
                    }
                    if name == "Bandwidth" {
                        let bandwidth = value
                            .parse::<u64>()
                            .map_err(|_| Error::from_reason(BAD_TEMPLATE))?;
                        literal
                            .push_str(&format!("{bandwidth:0width$}", width = width.unwrap_or(1)));
                    } else if width.is_none() {
                        literal.push_str(value);
                    } else {
                        return Err(Error::from_reason(BAD_TEMPLATE));
                    }
                }
                "Number" | "Time" if !manifest && numeric.insert(name) => {
                    pattern.push_str(&regex::escape(&literal));
                    literal.clear();
                    pattern.push_str(&format!("[0-9]{{{},20}}", width.unwrap_or(1)));
                }
                _ => return Err(Error::from_reason(BAD_TEMPLATE)),
            }
        }
        literal.push_str(rest);
        if !pattern.is_empty() {
            self.templates
                .insert(format!("^{pattern}{}$", regex::escape(&literal)));
        } else if manifest {
            self.manifests.insert(literal);
        } else {
            self.segments.insert(literal);
        }
        Ok(())
    }

    fn visit<'a>(
        &mut self,
        node: Node<'a, '_>,
        base: &Url,
        parents: &[Url],
        mut template: [Option<&'a str>; 3],
        depth: u8,
    ) -> Result<()> {
        if depth > 64 {
            return Err(Error::from_reason(BAD_DOCUMENT));
        }
        let children = || node.children().filter(Node::is_element);
        let mut expanded = Vec::new();
        for child in children().filter(|n| n.has_tag_name("BaseURL")) {
            if expanded.len() + parents.len() > 32 {
                return Err(Error::from_reason("DASH base limit exceeded"));
            }
            for parent in parents {
                expanded.push(resolve(parent, child.text().unwrap_or_default().trim())?);
            }
        }
        let bases = if expanded.is_empty() {
            parents
        } else {
            &expanded
        };
        if let Some(tag) = children().find(|n| n.has_tag_name("SegmentTemplate")) {
            for (field, value) in TEMPLATE_FIELDS.into_iter().zip(template.iter_mut()) {
                if let Some(current) = tag.attribute(field) {
                    *value = Some(current);
                }
            }
        }
        if node.has_tag_name("Representation")
            || node.has_tag_name("AdaptationSet")
                && !children().any(|n| n.has_tag_name("Representation"))
        {
            for value in template.iter().flatten() {
                for parent in bases {
                    self.add(resolve(parent, value)?, Some(node), false)?;
                }
            }
            if children().any(|n| n.has_tag_name("SegmentBase"))
                || !expanded.is_empty()
                    && template.iter().all(Option::is_none)
                    && bases.iter().all(|b| !b.path().ends_with('/'))
            {
                for parent in bases {
                    self.add(parent.clone(), None, false)?;
                }
            }
        }
        for child in children() {
            match child.tag_name().name() {
                "BaseURL" | "SegmentTemplate" => {}
                "Location" => self.add(
                    resolve(base, child.text().unwrap_or_default().trim())?,
                    None,
                    true,
                )?,
                "SegmentList" | "SegmentBase" => {
                    for item in child.descendants().filter(|n| {
                        matches!(
                            n.tag_name().name(),
                            "SegmentURL" | "Initialization" | "RepresentationIndex"
                        )
                    }) {
                        for value in ["media", "index", "sourceURL"]
                            .into_iter()
                            .filter_map(|k| item.attribute(k))
                        {
                            for parent in bases {
                                self.add(resolve(parent, value)?, None, false)?;
                            }
                        }
                    }
                }
                _ => self.visit(child, base, bases, template, depth + 1)?,
            }
        }
        Ok(())
    }
}

#[napi]
pub struct NativeDashScope {
    document: Url,
    manifests: HashSet<String>,
    segments: HashSet<String>,
    templates: RegexSet,
}

#[napi]
impl NativeDashScope {
    #[napi(constructor)]
    pub fn new(body: String, base: String) -> Result<Self> {
        let document = Url::parse(&base).map_err(|_| Error::from_reason(BAD_DOCUMENT))?;
        let xml = Document::parse_with_options(
            &body,
            ParsingOptions {
                allow_dtd: false,
                nodes_limit: 40_000,
                ..Default::default()
            },
        )
        .map_err(|_| Error::from_reason(BAD_DOCUMENT))?;
        let root = xml.root_element();
        if !root.has_tag_name("MPD") || root.descendants().filter(Node::is_element).count() > 10_000
        {
            return Err(Error::from_reason(BAD_DOCUMENT));
        }
        let mut refs = References::default();
        refs.visit(
            root,
            &document,
            std::slice::from_ref(&document),
            [None; 3],
            0,
        )?;
        let templates = RegexSetBuilder::new(refs.templates)
            .size_limit(8 * 1024 * 1024)
            .build()
            .map_err(|_| Error::from_reason(BAD_TEMPLATE))?;
        Ok(Self {
            document,
            manifests: refs.manifests,
            segments: refs.segments,
            templates,
        })
    }

    #[napi(getter)]
    pub fn base(&self) -> &str {
        self.document.as_str()
    }

    #[napi]
    pub fn allows(&self, reference: String, kind: String) -> bool {
        let Ok(url) = resolve(&self.document, &reference) else {
            return false;
        };
        match kind.as_str() {
            "manifest" => self.manifests.contains(url.as_str()),
            "segment" => {
                self.segments.contains(url.as_str()) || self.templates.is_match(url.as_str())
            }
            _ => false,
        }
    }
}
