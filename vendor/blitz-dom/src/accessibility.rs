use crate::{
    BaseDocument, ElementData, Node as BlitzDomNode, NodeData, NodeId as BlitzDomNodeId, local_name,
};
use accesskit::{
    Action, Node as AccessKitNode, NodeId, Rect, Role, Toggled, TreeId, TreeInfo, TreeUpdate,
};
use style::properties::longhands::visibility;

impl BaseDocument {
    pub fn build_accessibility_tree(&self) -> TreeUpdate {
        let mut nodes = std::collections::HashMap::new();
        let mut window = AccessKitNode::new(Role::Window);
        let mut hidden_nodes = std::collections::HashSet::new();
        let mut labelled_by_nodes = Vec::new();
        let mut described_by_nodes = Vec::new();

        self.visit(|node_id, node| {
            if node.is_hidden_from_accessibility_tree()
                || node
                    .parent
                    .map(|p| hidden_nodes.contains(&p))
                    .unwrap_or(false)
            {
                hidden_nodes.insert(node_id);
                return;
            }
            let parent = node
                .parent
                .and_then(|parent_id| nodes.get_mut(&parent_id))
                .map(|(_, parent)| parent)
                .unwrap_or(&mut window);
            let (id, builder) = self.build_accessibility_node(node, parent);

            if node.attr(local_name!("aria-labelledby")).is_some() {
                labelled_by_nodes.push(node_id);
            }
            if node.attr(local_name!("aria-describedby")).is_some() {
                described_by_nodes.push(node_id);
            }
            nodes.insert(node_id, (id, builder));
        });

        let mut label = FlatText::default();
        for node_id in labelled_by_nodes {
            let Some(id_refs) = self.nodes[node_id].attr(local_name!("aria-labelledby")) else {
                continue;
            };
            let Some((id, mut builder)) = nodes.remove(&node_id) else {
                continue;
            };
            let mut has_target = false;
            label.clear();
            for target in self.referenced_dom_ids_to_node_ids(id_refs) {
                if !has_target {
                    builder.clear_labelled_by();
                    has_target = true;
                }
                if target == node_id || nodes.contains_key(&target) {
                    builder.push_labelled_by(NodeId(target.as_u64()));
                }
                self.nodes[target].write_text_alternative(&mut label);
                label.break_word();
            }
            if !label.text.is_empty() {
                builder.set_label(label.text.as_str());
            }
            nodes.insert(node_id, (id, builder));
        }

        for node_id in described_by_nodes {
            let Some(id_refs) = self.nodes[node_id].attr(local_name!("aria-describedby")) else {
                continue;
            };
            let Some((id, mut builder)) = nodes.remove(&node_id) else {
                continue;
            };
            for target in self.referenced_dom_ids_to_node_ids(id_refs) {
                if target == node_id || nodes.contains_key(&target) {
                    builder.push_described_by(NodeId(target.as_u64()));
                }
            }
            nodes.insert(node_id, (id, builder));
        }

        // DownDraft grafts each document beneath its own synthetic window-level
        // tree, so unlike upstream Blitz this document tree does not add a
        // second synthetic Window above the DOM Document node. The real root
        // node id is small/JSON-safe; the graft layer supplies the outer
        // window/document viewport bounds.
        let focus_id = self
            .focus_node_id
            .filter(|id| nodes.contains_key(id))
            .map(|id| id.as_u64());
        let nodes: Vec<_> = nodes
            .into_iter()
            .map(|(_, (id, node))| (id, node))
            .collect();
        drop(window); // only a transient parent target for the root node

        let root_id = self.root_node_id.as_u64();
        // display:none/visibility:hidden pruning can make a previously
        // focused element disappear without a synchronous blur. AccessKit
        // consumers reject a focus id absent from the node list, so fall back
        // to the document root in that transitional state.
        let focus_id = focus_id.unwrap_or(root_id);
        let tree = TreeInfo::new(NodeId(root_id));
        TreeUpdate {
            tree_id: TreeId::ROOT,
            nodes,
            tree: Some(tree),
            focus: NodeId(focus_id),
        }
    }

    fn referenced_dom_ids_to_node_ids<'a>(
        &'a self,
        nodes_reference: &'a str,
    ) -> impl Iterator<Item = BlitzDomNodeId> + 'a {
        nodes_reference
            .split_ascii_whitespace()
            .filter_map(|dom_id| self.nodes_to_id.get(dom_id)?.first().copied())
    }

    fn build_accessibility_node(
        &self,
        node: &BlitzDomNode,
        parent: &mut AccessKitNode,
    ) -> (NodeId, AccessKitNode) {
        let id = NodeId(node.id.as_u64());

        let mut builder = AccessKitNode::default();

        // Geometry is document-space CSS px. DownDraft grafts each document
        // into the window tree with a scale+translation transform, so these
        // document-space bounds land in physical window coordinates without
        // every node carrying its own transform. CSS transforms are not yet
        // represented here; positions do include layout and scroll offsets.
        // Text nodes do not participate in taffy layout directly; their glyphs
        // live in the nearest inline root's parley layout. TextBrush carries
        // the originating DOM text node (without changing hit-test targeting),
        // letting us expose approximate per-run line-box bounds here.
        let participates_in_layout = matches!(
            node.data,
            NodeData::Element(_) | NodeData::AnonymousBlock(_) | NodeData::Document(_)
        );
        if participates_in_layout {
            let pos = node.unrounded_absolute_position(0.0, 0.0);
            let size = node.final_layout().size;
            if pos.x.is_finite()
                && pos.y.is_finite()
                && size.width.is_finite()
                && size.height.is_finite()
            {
                builder.set_bounds(Rect {
                    x0: pos.x as f64,
                    y0: pos.y as f64,
                    x1: (pos.x + size.width) as f64,
                    y1: (pos.y + size.height) as f64,
                });
            }
        }

        if !participates_in_layout
            && node.is_text_node()
            && let Some(bounds) = text_run_bounds(node)
        {
            builder.set_bounds(bounds);
        }

        if node.is_focussable() {
            builder.add_action(Action::Focus);
            builder.add_action(Action::Blur);
        }

        if node.parent.is_none() {
            builder.set_role(Role::Window)
        } else if let Some(element_data) = node.element_data() {
            let name = element_data.name.local.to_string();
            let role_attr = element_data.attr(local_name!("role"));

            // TODO: The roles of elements with strong native semantics cannot be overridden; see
            // https://www.w3.org/TR/wai-aria-1.2/#host_general_conflict.
            let role = role_attr
                .and_then(role_from_name)
                .or_else(|| role_from_element_data(element_data))
                .unwrap_or(Role::Unknown);

            builder.set_role(role);

            // https://www.w3.org/TR/wai-aria-1.2/#tree_exclusion
            if element_data.attr(local_name!("aria-hidden")) == Some("true") {
                builder.set_hidden();
            }

            if let Some(aria_expanded) = element_data.attr(local_name!("aria-expanded"))
                && let Ok(aria_expanded) = aria_expanded.parse()
            {
                builder.set_expanded(aria_expanded);
            }

            // Native form-control disablement is semantic even when authors
            // omit aria-disabled; the ARIA attribute remains the override for
            // custom controls.
            if element_data.attr(local_name!("disabled")).is_some()
                || element_data.attr(local_name!("aria-disabled")) == Some("true")
            {
                builder.set_disabled();
            }
            if element_data.attr(local_name!("readonly")).is_some()
                || element_data.attr(local_name!("aria-readonly")) == Some("true")
            {
                builder.set_read_only();
            }
            if element_data.attr(local_name!("required")).is_some()
                || element_data.attr(local_name!("aria-required")) == Some("true")
            {
                builder.set_required();
            }

            if let Some(aria_selected) = element_data.attr(local_name!("aria-selected"))
                && let Ok(aria_selected) = aria_selected.parse()
            {
                builder.set_selected(aria_selected);
            }

            if let Some(aria_label) = element_data.attr(local_name!("aria-label")) {
                builder.set_label(aria_label);
            } else if name == "img"
                && let Some(alt) = element_data.attr(local_name!("alt"))
            {
                // Text children do not exist for replaced elements, so carry
                // the standard alt-text accessible name explicitly.
                builder.set_label(alt);
            } else if name == "input"
                && matches!(
                    element_data.attr(local_name!("type")).unwrap_or("text"),
                    "button" | "submit" | "reset" | "image"
                )
                && let Some(value) = element_data
                    .attr(local_name!("value"))
                    .or_else(|| element_data.attr(local_name!("alt")))
            {
                // Button-like inputs have no text content; value/alt is their
                // native accessible-name fallback.
                builder.set_label(value);
            }
            if let Some(aria_description) = element_data.attr(local_name!("aria-description")) {
                builder.set_description(aria_description);
            }
            if let Some(aria_level) = element_data.attr(local_name!("aria-level"))
                && let Ok(aria_level) = aria_level.parse::<usize>()
                // Accesskit levels are 0-based, while ARIA levels are 1-based
                // See https://docs.rs/accesskit/latest/accesskit/struct.Node.html#method.level
                && let Some(aria_level) = aria_level.checked_sub(1)
            {
                builder.set_level(aria_level);
            } else if let Some(default_level) = default_level_for_tag(&name) {
                builder.set_level(default_level);
            } else if let Some(default_level) = default_level_for_role(role) {
                builder.set_level(default_level);
            }

            if let Some(input) = element_data.text_input_data() {
                builder.set_value(input.editor.text().to_string());
                builder.add_action(Action::SetValue);
            }

            if matches!(
                role,
                Role::CheckBox
                    | Role::RadioButton
                    | Role::MenuItemCheckBox
                    | Role::MenuItemRadio
                    | Role::Switch
            ) {
                // Native checkbox/radio state lives in SpecialElementData and
                // changes on activation without rewriting the source `checked`
                // attribute. Prefer that live state; ARIA/static attributes are
                // the fallback for custom controls.
                let checked = element_data.checkbox_input_checked().unwrap_or_else(|| {
                    element_data.attr(local_name!("checked")).is_some()
                        || element_data.attr(local_name!("aria-checked")) == Some("true")
                });
                builder.set_toggled(Toggled::from(checked));
            }

            if matches!(
                role,
                Role::Button
                    | Role::Link
                    | Role::CheckBox
                    | Role::RadioButton
                    | Role::MenuItem
                    | Role::MenuItemCheckBox
                    | Role::MenuItemRadio
                    | Role::ListBoxOption
                    | Role::Tab
                    | Role::DisclosureTriangle
                    | Role::Switch
                    | Role::TextInput
                    | Role::MultilineTextInput
                    | Role::ComboBox
            ) {
                builder.add_action(Action::Click);
            }

            builder.set_html_tag(name);
        } else if node.is_text_node() {
            builder.set_role(Role::TextRun);
            builder.set_value(node.text_content());
            parent.push_labelled_by(id)
        }

        // Scroll containers expose both their offsets/range and directional
        // scroll actions. The OSR host can route the actions back into the
        // same scroll mutation API used by keyboard/controller navigation.
        let (max_x, max_y) = if participates_in_layout {
            (
                (node.scroll_width() - node.client_width()).max(0.0) as f64,
                (node.scroll_height() - node.client_height()).max(0.0) as f64,
            )
        } else {
            (0.0, 0.0)
        };
        if max_x > 0.5 {
            builder.set_scroll_x(node.scroll_offset().x);
            builder.set_scroll_x_min(0.0);
            builder.set_scroll_x_max(max_x);
            builder.add_action(Action::ScrollLeft);
            builder.add_action(Action::ScrollRight);
        }
        if max_y > 0.5 {
            builder.set_scroll_y(node.scroll_offset().y);
            builder.set_scroll_y_min(0.0);
            builder.set_scroll_y_max(max_y);
            builder.add_action(Action::ScrollUp);
            builder.add_action(Action::ScrollDown);
        }
        if participates_in_layout {
            // ScrollIntoView applies to the action target itself (any laid-out
            // element), unlike the directional/absolute scroll actions below
            // which belong to scroll containers.
            builder.add_action(Action::ScrollIntoView);
        }
        if max_x > 0.5 || max_y > 0.5 {
            builder.add_action(Action::SetScrollOffset);
        }

        parent.push_child(id);

        (id, builder)
    }
}

/// Union the line-box fragments generated by one DOM text node, converted
/// into document CSS px. AccessKit has one bounds rect per node rather than a
/// fragment list, so wrapped text necessarily reports the union of its lines.
fn text_run_bounds(node: &BlitzDomNode) -> Option<Rect> {
    use parley::PositionedLayoutItem;

    let inline_root = node.inline_root_ancestor()?;
    let inline_layout = inline_root.element_data()?.inline_layout_data.as_ref()?;
    let layout = &inline_layout.layout;
    let scale = layout.scale();
    if !scale.is_finite() || scale <= 0.0 {
        return None;
    }

    let root_layout = inline_root.unrounded_layout();
    let content_box_inset = root_layout.padding + root_layout.border;
    let origin_x = content_box_inset.left;
    let origin_y = content_box_inset.top + inline_layout.block_offset;

    let mut union: Option<(f32, f32, f32, f32)> = None;
    for line in layout.lines() {
        let metrics = line.metrics();
        for item in line.items() {
            let PositionedLayoutItem::GlyphRun(glyph_run) = item else {
                continue;
            };
            if glyph_run.style().brush.text_node_id != Some(node.id) {
                continue;
            }
            let x0 = glyph_run.offset();
            let x1 = x0 + glyph_run.advance();
            let y0 = metrics.block_min_coord;
            let y1 = metrics.block_max_coord;
            union = Some(match union {
                Some((lx, ty, rx, by)) => (lx.min(x0), ty.min(y0), rx.max(x1), by.max(y1)),
                None => (x0, y0, x1, y1),
            });
        }
    }
    let (x0, y0, x1, y1) = union?;
    let root_pos = inline_root.unrounded_absolute_position(0.0, 0.0);
    let left = root_pos.x + origin_x + x0 / scale;
    let top = root_pos.y + origin_y + y0 / scale;
    let right = root_pos.x + origin_x + x1 / scale;
    let bottom = root_pos.y + origin_y + y1 / scale;
    if ![left, top, right, bottom].iter().all(|v| v.is_finite()) || right <= left || bottom <= top {
        return None;
    }
    Some(Rect {
        x0: left as f64,
        y0: top as f64,
        x1: right as f64,
        y1: bottom as f64,
    })
}

impl BlitzDomNode {
    // https://www.w3.org/TR/wai-aria-1.2/#tree_exclusion
    fn is_hidden_from_accessibility_tree(&self) -> bool {
        self.try_stylo_element_data()
            .as_ref()
            .and_then(|s| s.get())
            .map(|s| {
                s.styles.is_display_none()
                    || s.styles.primary().clone_visibility()
                        == visibility::computed_value::T::Hidden
            })
            .unwrap_or(false)
    }

    fn write_text_alternative(&self, out: &mut FlatText) {
        match self
            .attr(local_name!("aria-label"))
            .filter(|aria_label| !aria_label.trim_ascii().is_empty())
        {
            Some(aria_label) => out.push(aria_label),
            None => self.write_flat_text_content(out),
        }
    }

    fn write_flat_text_content(&self, out: &mut FlatText) {
        match &self.data {
            NodeData::Text(data) => out.push(&data.content),
            NodeData::Element(..) | NodeData::AnonymousBlock(..) => {
                for &child_id in &self.children {
                    self.with(child_id).write_flat_text_content(out);
                }
            }
            _ => {}
        }
    }
}

#[derive(Default)]
struct FlatText {
    text: String,
    pending_space: bool,
}

impl FlatText {
    fn push(&mut self, text: &str) {
        for (i, word) in text.split(|c: char| c.is_ascii_whitespace()).enumerate() {
            self.pending_space |= i > 0;
            if word.is_empty() {
                continue;
            }
            if self.pending_space && !self.text.is_empty() {
                self.text.push(' ');
            }
            self.pending_space = false;
            self.text.push_str(word);
        }
    }

    fn break_word(&mut self) {
        self.pending_space = true;
    }

    fn clear(&mut self) {
        self.text.clear();
        self.pending_space = false;
    }
}

fn role_from_name(name: &str) -> Option<Role> {
    match name {
        "alert" => Some(Role::Alert),
        "alertdialog" => Some(Role::AlertDialog),
        "button" => Some(Role::Button),
        "checkbox" => Some(Role::CheckBox),
        "dialog" => Some(Role::Dialog),
        "gridcell" => Some(Role::GridCell),
        "link" => Some(Role::Link),
        "log" => Some(Role::Log),
        "marquee" => Some(Role::Marquee),
        "menuitem" => Some(Role::MenuItem),
        "menuitemcheckbox" => Some(Role::MenuItemCheckBox),
        "menuitemradio" => Some(Role::MenuItemRadio),
        "option" => Some(Role::ListBoxOption),
        "progressbar" => Some(Role::ProgressIndicator),
        "radio" => Some(Role::RadioButton),
        "scrollbar" => Some(Role::ScrollBar),
        "slider" => Some(Role::Slider),
        "spinbutton" => Some(Role::SpinButton),
        "status" => Some(Role::Status),
        "tab" => Some(Role::Tab),
        "tabpanel" => Some(Role::TabPanel),
        "textbox" => Some(Role::TextInput),
        "timer" => Some(Role::Timer),
        "tooltip" => Some(Role::Tooltip),
        "treeitem" => Some(Role::TreeItem),
        "combobox" => Some(Role::ComboBox),
        "grid" => Some(Role::Grid),
        "listbox" => Some(Role::ListBox),
        "menu" => Some(Role::Menu),
        "menubar" => Some(Role::MenuBar),
        "radiogroup" => Some(Role::RadioGroup),
        "tablist" => Some(Role::TabList),
        "tree" => Some(Role::Tree),
        "treegrid" => Some(Role::TreeGrid),
        "article" => Some(Role::Article),
        "columnheader" => Some(Role::ColumnHeader),
        "definition" => Some(Role::Definition),
        "document" => Some(Role::Document),
        "group" => Some(Role::Group),
        "heading" => Some(Role::Heading),
        "img" => Some(Role::Image),
        "list" => Some(Role::List),
        "listitem" => Some(Role::ListItem),
        "math" => Some(Role::Math),
        "note" => Some(Role::Note),
        "region" => Some(Role::Region),
        "row" => Some(Role::Row),
        "rowgroup" => Some(Role::RowGroup),
        "rowheader" => Some(Role::RowHeader),
        "toolbar" => Some(Role::Toolbar),
        "application" => Some(Role::Application),
        "banner" => Some(Role::Banner),
        "complementary" => Some(Role::Complementary),
        "contentinfo" => Some(Role::ContentInfo),
        "form" => Some(Role::Form),
        "main" => Some(Role::Main),
        "navigation" => Some(Role::Navigation),
        "search" => Some(Role::Search),
        _ => None,
    }
}

fn default_level_for_tag(name: &str) -> Option<usize> {
    // Accesskit levels are 0-based, while ARIA levels are 1-based
    // See https://docs.rs/accesskit/latest/accesskit/struct.Node.html#method.level
    match name {
        "h1" => Some(0),
        "h2" => Some(1),
        "h3" => Some(2),
        "h4" => Some(3),
        "h5" => Some(4),
        "h6" => Some(5),
        _ => None,
    }
}

fn default_level_for_role(role: Role) -> Option<usize> {
    match role {
        // ARIA specifies an implicit level of 2 for the heading role. Accesskit levels are 0-based,
        // so this turns into level 1
        Role::Heading => Some(1),
        _ => None,
    }
}

fn role_from_element_data(element_data: &ElementData) -> Option<Role> {
    // <https://www.w3.org/TR/html-aam-1.0/>
    match &*element_data.name.local {
        // Document structure
        "article" => Some(Role::Article),
        "aside" => Some(Role::Complementary),
        "footer" => Some(Role::Footer),
        "header" => Some(Role::Header),
        "main" => Some(Role::Main),
        "nav" => Some(Role::Navigation),
        "search" => Some(Role::Search),
        "section" => Some(Role::Section),
        "h1" | "h2" | "h3" | "h4" | "h5" | "h6" => Some(Role::Heading),
        "p" => Some(Role::Paragraph),
        "blockquote" => Some(Role::Blockquote),
        "figure" => Some(Role::Figure),
        "figcaption" | "caption" => Some(Role::Caption),
        "hr" => Some(Role::Splitter),

        // Grouping
        "ul" | "ol" | "menu" => Some(Role::List),
        "li" => Some(Role::ListItem),
        "dl" => Some(Role::DescriptionList),
        "dt" => Some(Role::Term),
        "dd" => Some(Role::Definition),
        "dialog" => Some(Role::Dialog),
        "fieldset" => Some(Role::Group),
        "form" => Some(Role::Form),
        "div" => Some(Role::GenericContainer),

        // Tables
        "table" => Some(Role::Table),
        "thead" | "tbody" | "tfoot" => Some(Role::RowGroup),
        "tr" => Some(Role::Row),
        "td" => Some(Role::Cell),
        "th" => match element_data.attr(local_name!("scope")) {
            Some("row") | Some("rowgroup") => Some(Role::RowHeader),
            _ => Some(Role::ColumnHeader),
        },

        // Interactive
        // An <a> is only a link when it has an href.
        "a" => match element_data.attr(local_name!("href")) {
            Some(_) => Some(Role::Link),
            None => Some(Role::GenericContainer),
        },
        "button" => Some(Role::Button),
        "label" => Some(Role::Label),
        "legend" => Some(Role::Label),
        "select" => match element_data.attr(local_name!("multiple")) {
            Some(_) => Some(Role::ListBox),
            None => Some(Role::ComboBox),
        },
        "option" => Some(Role::ListBoxOption),
        "textarea" => Some(Role::MultilineTextInput),
        "progress" => Some(Role::ProgressIndicator),
        "meter" => Some(Role::Meter),
        "output" => Some(Role::Status),
        "summary" => Some(Role::DisclosureTriangle),

        // Inline semantics
        "code" => Some(Role::Code),
        "em" => Some(Role::Emphasis),
        "strong" => Some(Role::Strong),
        "mark" => Some(Role::Mark),
        "time" => Some(Role::Time),
        "img" => Some(Role::Image),
        "iframe" => Some(Role::Iframe),

        "input" => {
            let ty = element_data.attr(local_name!("type")).unwrap_or("text");
            match ty {
                "button" | "submit" | "reset" => Some(Role::Button),
                "checkbox" => Some(Role::CheckBox),
                "color" => Some(Role::ColorWell),
                "date" => Some(Role::DateInput),
                "datetime-local" => Some(Role::DateTimeInput),
                "email" => Some(Role::EmailInput),
                "number" => Some(Role::NumberInput),
                "password" => Some(Role::PasswordInput),
                "radio" => Some(Role::RadioButton),
                "range" => Some(Role::Slider),
                "search" => Some(Role::SearchInput),
                "tel" => Some(Role::PhoneNumberInput),
                "time" => Some(Role::TimeInput),
                _ => Some(Role::TextInput),
            }
        }
        _ => None,
    }
}
