//! Crack-free DCEL tessellation into indexed triangles for GPU MSAA rendering.
//!
//! Each undirected edge `(2*e, 2*e + 1)` is flattened once so twin half-edges
//! emit bit-identical vertices in reverse order, guaranteeing zero T-junctions
//! or cracks between adjacent faces. Each filled face (outer ring + holes) is
//! triangulated via hole-bridging + earcut.

use crate::geom::quad_at;
use crate::{EMPTY, Map, P, TWIPS_PER_PX, build};

const MAX_QUAD_SUBDIVS: usize = 64;

/// Triangulated planar map ready for GPU upload.
///
/// - `positions`: flat `[x0, y0, x1, y1, ...]` in CSS pixels.
/// - `fills`: one `fill_id` per vertex (length = `positions.len() / 2`).
/// - `indices`: triangle list (3 vertex indices per triangle).
#[derive(Clone, Debug, Default)]
pub struct Mesh {
    pub positions: Vec<f32>,
    pub fills: Vec<u32>,
    pub indices: Vec<u32>,
}

/// Flattened interior points of each undirected edge `e` (excluding endpoints).
fn flatten_undirected_edges(map: &Map, tol_twips: f64) -> Vec<Vec<(f32, f32)>> {
    let tol = tol_twips.max(0.25);
    let inv_scale = 1.0 / TWIPS_PER_PX as f64;
    let edge_count = map.halfs.len() / 2;
    let mut out = Vec::with_capacity(edge_count);

    for e in 0..edge_count {
        let h0 = map.halfs[e * 2];
        let h1 = map.halfs[e * 2 + 1];
        let Some(c) = h0.ctrl else {
            out.push(Vec::new());
            continue;
        };
        let a = map.verts[h0.origin as usize];
        let b = map.verts[h1.origin as usize];
        let mx = 0.5 * (a.0 as f64 + b.0 as f64) - c.0 as f64;
        let my = 0.5 * (a.1 as f64 + b.1 as f64) - c.1 as f64;
        let dev = 0.5 * mx.hypot(my);
        if dev <= tol {
            out.push(Vec::new());
            continue;
        }
        let n = (dev / tol).sqrt().ceil().clamp(2.0, MAX_QUAD_SUBDIVS as f64) as usize;
        let mut pts = Vec::with_capacity(n - 1);
        for i in 1..n {
            // Symmetric evaluation around t = 0.5 guarantees exact reversal.
            let (x, y) = if i * 2 <= n {
                let t = i as f64 / n as f64;
                quad_at(a, c, b, t)
            } else {
                let t = (n - i) as f64 / n as f64;
                quad_at(b, c, a, t)
            };
            pts.push(((x * inv_scale) as f32, (y * inv_scale) as f32));
        }
        out.push(pts);
    }
    out
}

fn px_point(p: P) -> (f32, f32) {
    (
        (p.0 as f64 / TWIPS_PER_PX as f64) as f32,
        (p.1 as f64 / TWIPS_PER_PX as f64) as f32,
    )
}

/// Walk a DCEL cycle using pre-flattened undirected edge points.
fn cycle_points(map: &Map, start: u32, edge_pts: &[Vec<(f32, f32)>]) -> Vec<(f32, f32)> {
    let mut pts = Vec::new();
    let mut edge = start;
    for _ in 0..=map.halfs.len() {
        let h = map.halfs[edge as usize];
        pts.push(px_point(map.verts[h.origin as usize]));
        let e = (edge as usize) >> 1;
        let inner = &edge_pts[e];
        if (edge & 1) == 0 {
            pts.extend_from_slice(inner);
        } else {
            pts.extend(inner.iter().rev().copied());
        }
        edge = h.next;
        if edge == start || edge == build::NONE {
            break;
        }
    }
    pts
}

impl Map {
    /// Tessellate all filled faces into a crack-free indexed triangle mesh.
    /// `tol_twips` is the maximum allowed curve chord error in twips.
    pub fn tessellate(&self, tol_twips: f64) -> Mesh {
        let mut mesh = Mesh::default();
        if self.halfs.is_empty() || self.faces.is_empty() {
            return mesh;
        }

        let edge_pts = flatten_undirected_edges(self, tol_twips);

        for face in &self.faces {
            if face.fill == EMPTY {
                continue;
            }
            let Some(outer_start) = face.outer else {
                continue;
            };
            let outer = cycle_points(self, outer_start, &edge_pts);
            if outer.len() < 3 {
                continue;
            }

            let mut holes: Vec<Vec<(f32, f32)>> = Vec::with_capacity(face.inner.len());
            for &inner_start in &face.inner {
                let hole = cycle_points(self, inner_start, &edge_pts);
                if hole.len() >= 3 {
                    holes.push(hole);
                }
            }

            let base_vert = (mesh.positions.len() / 2) as u32;
            let mut verts: Vec<(f32, f32)> = Vec::new();
            let mut hole_offsets: Vec<usize> = Vec::with_capacity(holes.len());

            verts.extend_from_slice(&outer);
            for hole in &holes {
                hole_offsets.push(verts.len());
                verts.extend_from_slice(hole);
            }

            let tris = earcut(&verts, &hole_offsets);
            if tris.is_empty() {
                continue;
            }

            mesh.positions.reserve(verts.len() * 2);
            mesh.fills.reserve(verts.len());
            for &(x, y) in &verts {
                mesh.positions.push(x);
                mesh.positions.push(y);
                mesh.fills.push(face.fill);
            }
            mesh.indices.reserve(tris.len());
            for idx in tris {
                mesh.indices.push(base_vert + idx as u32);
            }
        }

        mesh
    }
}

// ------------------------------------------------------------
// Earcut polygon triangulation with holes (arena-based)
// ------------------------------------------------------------

#[derive(Clone, Copy)]
struct Node {
    /// Index into the face's vertex list.
    i: usize,
    x: f64,
    y: f64,
    prev: usize,
    next: usize,
    steiner: bool,
}

struct Earcut {
    nodes: Vec<Node>,
    triangles: Vec<usize>,
}

fn earcut(verts: &[(f32, f32)], hole_indices: &[usize]) -> Vec<usize> {
    let outer_end = hole_indices.first().copied().unwrap_or(verts.len());
    if outer_end < 3 {
        return Vec::new();
    }

    let mut ec = Earcut {
        nodes: Vec::with_capacity(verts.len() + hole_indices.len() * 2),
        triangles: Vec::with_capacity(verts.len() * 3),
    };

    let Some(mut outer_node) = ec.linked_list(verts, 0, outer_end, true) else {
        return Vec::new();
    };
    if ec.nodes[outer_node].next == ec.nodes[outer_node].prev {
        return Vec::new();
    }

    if !hole_indices.is_empty() {
        outer_node = ec.eliminate_holes(verts, hole_indices, outer_node);
    }

    ec.earcut_linked(outer_node, 0);
    ec.triangles
}

impl Earcut {
    fn new_node(&mut self, i: usize, x: f64, y: f64) -> usize {
        let id = self.nodes.len();
        self.nodes.push(Node {
            i,
            x,
            y,
            prev: id,
            next: id,
            steiner: false,
        });
        id
    }

    fn insert_node(&mut self, i: usize, x: f64, y: f64, last: Option<usize>) -> usize {
        let p = self.new_node(i, x, y);
        match last {
            None => {
                self.nodes[p].prev = p;
                self.nodes[p].next = p;
            }
            Some(l) => {
                let ln = self.nodes[l].next;
                self.nodes[p].next = ln;
                self.nodes[p].prev = l;
                self.nodes[ln].prev = p;
                self.nodes[l].next = p;
            }
        }
        p
    }

    fn remove_node(&mut self, p: usize) {
        let prev = self.nodes[p].prev;
        let next = self.nodes[p].next;
        self.nodes[prev].next = next;
        self.nodes[next].prev = prev;
    }

    /// Build a circular doubly-linked list for `verts[start..end]`, oriented
    /// clockwise (`signed_area > 0`) when `clockwise` is true, else CCW.
    fn linked_list(
        &mut self,
        verts: &[(f32, f32)],
        start: usize,
        end: usize,
        clockwise: bool,
    ) -> Option<usize> {
        let mut area = 0.0;
        let mut j = end - 1;
        for i in start..end {
            area += (verts[j].0 as f64 - verts[i].0 as f64)
                * (verts[i].1 as f64 + verts[j].1 as f64);
            j = i;
        }

        let mut last: Option<usize> = None;
        if clockwise == (area > 0.0) {
            for i in start..end {
                last = Some(self.insert_node(i, verts[i].0 as f64, verts[i].1 as f64, last));
            }
        } else {
            for i in (start..end).rev() {
                last = Some(self.insert_node(i, verts[i].0 as f64, verts[i].1 as f64, last));
            }
        }

        if let Some(l) = last {
            let ln = self.nodes[l].next;
            if self.equals(l, ln) {
                self.remove_node(l);
                last = Some(ln);
            }
        }
        last
    }

    fn filter_points(&mut self, start: usize, end: Option<usize>) -> usize {
        let mut end = end.unwrap_or(start);
        let mut p = start;
        loop {
            let mut again = false;
            let next = self.nodes[p].next;
            let prev = self.nodes[p].prev;
            if !self.nodes[p].steiner && (self.equals(p, next) || self.area(prev, p, next) == 0.0) {
                self.remove_node(p);
                p = prev;
                end = prev;
                if p == self.nodes[p].next {
                    break;
                }
                again = true;
            } else {
                p = next;
            }
            if !again && p == end {
                break;
            }
        }
        end
    }

    fn earcut_linked(&mut self, ear: usize, pass: u8) {
        let mut ear = ear;
        let mut stop = ear;

        while self.nodes[ear].prev != self.nodes[ear].next {
            let prev = self.nodes[ear].prev;
            let next = self.nodes[ear].next;

            if self.is_ear(ear) {
                self.triangles.push(self.nodes[prev].i);
                self.triangles.push(self.nodes[ear].i);
                self.triangles.push(self.nodes[next].i);

                self.remove_node(ear);

                ear = self.nodes[next].next;
                stop = self.nodes[next].next;
                continue;
            }

            ear = next;

            if ear == stop {
                if pass == 0 {
                    let filtered = self.filter_points(ear, None);
                    self.earcut_linked(filtered, 1);
                } else if pass == 1 {
                    let filtered = self.filter_points(ear, None);
                    let cured = self.cure_local_intersections(filtered);
                    self.earcut_linked(cured, 2);
                } else if pass == 2 {
                    self.split_earcut(ear);
                }
                break;
            }
        }
    }

    fn is_ear(&self, ear: usize) -> bool {
        let a = self.nodes[ear].prev;
        let b = ear;
        let c = self.nodes[ear].next;

        if self.area(a, b, c) >= 0.0 {
            return false;
        }

        let ax = self.nodes[a].x;
        let ay = self.nodes[a].y;
        let bx = self.nodes[b].x;
        let by = self.nodes[b].y;
        let cx = self.nodes[c].x;
        let cy = self.nodes[c].y;

        let x0 = ax.min(bx).min(cx);
        let y0 = ay.min(by).min(cy);
        let x1 = ax.max(bx).max(cx);
        let y1 = ay.max(by).max(cy);

        let mut p = self.nodes[c].next;
        while p != a {
            let px = self.nodes[p].x;
            let py = self.nodes[p].y;
            if px >= x0
                && px <= x1
                && py >= y0
                && py <= y1
                && point_in_triangle_except_first(ax, ay, bx, by, cx, cy, px, py)
                && self.area(self.nodes[p].prev, p, self.nodes[p].next) >= 0.0
            {
                return false;
            }
            p = self.nodes[p].next;
        }
        true
    }

    fn cure_local_intersections(&mut self, mut start: usize) -> usize {
        let mut p = start;
        loop {
            let a = self.nodes[p].prev;
            let b = self.nodes[self.nodes[p].next].next;

            if !self.equals(a, b)
                && self.intersects(a, p, self.nodes[p].next, b)
                && self.locally_inside(a, b)
                && self.locally_inside(b, a)
            {
                self.triangles.push(self.nodes[a].i);
                self.triangles.push(self.nodes[p].i);
                self.triangles.push(self.nodes[b].i);

                let pn = self.nodes[p].next;
                self.remove_node(p);
                self.remove_node(pn);

                p = b;
                start = b;
            }
            p = self.nodes[p].next;
            if p == start {
                break;
            }
        }
        self.filter_points(p, None)
    }

    fn split_earcut(&mut self, start: usize) {
        let mut a = start;
        loop {
            let mut b = self.nodes[self.nodes[a].next].next;
            while b != self.nodes[a].prev {
                if self.nodes[a].i != self.nodes[b].i && self.is_valid_diagonal(a, b) {
                    let mut c = self.split_polygon(a, b);
                    let a2 = self.filter_points(a, Some(self.nodes[a].next));
                    c = self.filter_points(c, Some(self.nodes[c].next));
                    self.earcut_linked(a2, 0);
                    self.earcut_linked(c, 0);
                    return;
                }
                b = self.nodes[b].next;
            }
            a = self.nodes[a].next;
            if a == start {
                break;
            }
        }
    }

    fn eliminate_holes(
        &mut self,
        verts: &[(f32, f32)],
        hole_indices: &[usize],
        mut outer_node: usize,
    ) -> usize {
        let mut queue: Vec<usize> = Vec::with_capacity(hole_indices.len());
        for (h, &start) in hole_indices.iter().enumerate() {
            let end = hole_indices.get(h + 1).copied().unwrap_or(verts.len());
            if let Some(list) = self.linked_list(verts, start, end, false) {
                if list == self.nodes[list].next {
                    self.nodes[list].steiner = true;
                }
                queue.push(self.get_leftmost(list));
            }
        }

        queue.sort_by(|&a, &b| {
            self.nodes[a]
                .x
                .total_cmp(&self.nodes[b].x)
                .then_with(|| self.nodes[a].y.total_cmp(&self.nodes[b].y))
        });

        for hole in queue {
            outer_node = self.eliminate_hole(hole, outer_node);
        }
        outer_node
    }

    fn eliminate_hole(&mut self, hole: usize, outer_node: usize) -> usize {
        let Some(bridge) = self.find_hole_bridge(hole, outer_node) else {
            return outer_node;
        };
        let bridge_reverse = self.split_polygon(bridge, hole);
        self.filter_points(bridge_reverse, Some(self.nodes[bridge_reverse].next));
        self.filter_points(bridge, Some(self.nodes[bridge].next))
    }

    fn find_hole_bridge(&self, hole: usize, outer_node: usize) -> Option<usize> {
        let mut p = outer_node;
        let hx = self.nodes[hole].x;
        let hy = self.nodes[hole].y;
        let mut qx = f64::NEG_INFINITY;
        let mut m: Option<usize> = None;

        // Check for a vertex on the outer polygon directly touching the hole vertex.
        if self.equals(hole, p) {
            return Some(p);
        }
        loop {
            if self.equals(hole, p) {
                return Some(p);
            }
            let pn = self.nodes[p].next;
            let py = self.nodes[p].y;
            let pny = self.nodes[pn].y;
            if hy <= py && hy >= pny && pny != py {
                let x = self.nodes[p].x + (hy - py) * (self.nodes[pn].x - self.nodes[p].x) / (pny - py);
                if x <= hx && x > qx {
                    qx = x;
                    m = Some(if self.nodes[p].x < self.nodes[pn].x { p } else { pn });
                    if x == hx {
                        return m;
                    }
                }
            }
            p = pn;
            if p == outer_node {
                break;
            }
        }

        let mut m = m?;
        let stop = m;
        let mx = self.nodes[m].x;
        let my = self.nodes[m].y;
        let mut tan_min = f64::INFINITY;

        p = m;
        loop {
            let px = self.nodes[p].x;
            let py = self.nodes[p].y;
            if hx >= px
                && px >= mx
                && hx != px
                && point_in_triangle(
                    if hy < my { hx } else { qx },
                    hy,
                    mx,
                    my,
                    if hy < my { qx } else { hx },
                    hy,
                    px,
                    py,
                )
            {
                let tan = (hy - py).abs() / (hx - px);
                if self.locally_inside(p, hole)
                    && (tan < tan_min
                        || (tan == tan_min
                            && (px > self.nodes[m].x
                                || (px == self.nodes[m].x && self.sector_contains_sector(m, p)))))
                {
                    m = p;
                    tan_min = tan;
                }
            }
            p = self.nodes[p].next;
            if p == stop {
                break;
            }
        }

        Some(m)
    }

    fn sector_contains_sector(&self, m: usize, p: usize) -> bool {
        self.area(self.nodes[m].prev, m, self.nodes[p].prev) < 0.0
            && self.area(self.nodes[p].next, m, self.nodes[m].next) < 0.0
    }

    fn get_leftmost(&self, start: usize) -> usize {
        let mut p = start;
        let mut leftmost = start;
        loop {
            if self.nodes[p].x < self.nodes[leftmost].x
                || (self.nodes[p].x == self.nodes[leftmost].x
                    && self.nodes[p].y < self.nodes[leftmost].y)
            {
                leftmost = p;
            }
            p = self.nodes[p].next;
            if p == start {
                break;
            }
        }
        leftmost
    }

    fn split_polygon(&mut self, a: usize, b: usize) -> usize {
        let a2 = self.new_node(self.nodes[a].i, self.nodes[a].x, self.nodes[a].y);
        let b2 = self.new_node(self.nodes[b].i, self.nodes[b].x, self.nodes[b].y);
        let an = self.nodes[a].next;
        let bp = self.nodes[b].prev;

        self.nodes[a].next = b;
        self.nodes[b].prev = a;

        self.nodes[a2].next = an;
        self.nodes[an].prev = a2;

        self.nodes[b2].next = a2;
        self.nodes[a2].prev = b2;

        self.nodes[bp].next = b2;
        self.nodes[b2].prev = bp;

        b2
    }

    fn is_valid_diagonal(&self, a: usize, b: usize) -> bool {
        self.nodes[self.nodes[a].next].i != self.nodes[b].i
            && self.nodes[self.nodes[a].prev].i != self.nodes[b].i
            && !self.intersects_polygon(a, b)
            && ((self.locally_inside(a, b)
                && self.locally_inside(b, a)
                && self.middle_inside(a, b)
                && (self.area(self.nodes[a].prev, a, self.nodes[b].prev) != 0.0
                    || self.area(a, self.nodes[b].prev, b) != 0.0))
                || (self.equals(a, b)
                    && self.area(self.nodes[a].prev, a, self.nodes[a].next) > 0.0
                    && self.area(self.nodes[b].prev, b, self.nodes[b].next) > 0.0))
    }

    fn intersects_polygon(&self, a: usize, b: usize) -> bool {
        let mut p = a;
        loop {
            let pn = self.nodes[p].next;
            if self.nodes[p].i != self.nodes[a].i
                && self.nodes[pn].i != self.nodes[a].i
                && self.nodes[p].i != self.nodes[b].i
                && self.nodes[pn].i != self.nodes[b].i
                && self.intersects(p, pn, a, b)
            {
                return true;
            }
            p = pn;
            if p == a {
                break;
            }
        }
        false
    }

    fn locally_inside(&self, a: usize, b: usize) -> bool {
        let ap = self.nodes[a].prev;
        let an = self.nodes[a].next;
        if self.area(ap, a, an) < 0.0 {
            self.area(a, b, an) >= 0.0 && self.area(a, ap, b) >= 0.0
        } else {
            self.area(a, b, ap) < 0.0 || self.area(a, an, b) < 0.0
        }
    }

    fn middle_inside(&self, a: usize, b: usize) -> bool {
        let mut p = a;
        let mut inside = false;
        let px = (self.nodes[a].x + self.nodes[b].x) * 0.5;
        let py = (self.nodes[a].y + self.nodes[b].y) * 0.5;
        loop {
            let pn = self.nodes[p].next;
            let p_y = self.nodes[p].y;
            let pn_y = self.nodes[pn].y;
            if ((p_y > py) != (pn_y > py))
                && pn_y != p_y
                && (px < (self.nodes[pn].x - self.nodes[p].x) * (py - p_y) / (pn_y - p_y)
                    + self.nodes[p].x)
            {
                inside = !inside;
            }
            p = pn;
            if p == a {
                break;
            }
        }
        inside
    }

    fn area(&self, p: usize, q: usize, r: usize) -> f64 {
        let pn = &self.nodes[p];
        let qn = &self.nodes[q];
        let rn = &self.nodes[r];
        (qn.y - pn.y) * (rn.x - qn.x) - (qn.x - pn.x) * (rn.y - qn.y)
    }

    fn equals(&self, p1: usize, p2: usize) -> bool {
        self.nodes[p1].x == self.nodes[p2].x && self.nodes[p1].y == self.nodes[p2].y
    }

    fn intersects(&self, p1: usize, q1: usize, p2: usize, q2: usize) -> bool {
        let o1 = sign(self.area(p1, q1, p2));
        let o2 = sign(self.area(p1, q1, q2));
        let o3 = sign(self.area(p2, q2, p1));
        let o4 = sign(self.area(p2, q2, q1));
        if o1 != o2 && o3 != o4 {
            return true;
        }
        if o1 == 0 && self.on_segment(p1, p2, q1) {
            return true;
        }
        if o2 == 0 && self.on_segment(p1, q2, q1) {
            return true;
        }
        if o3 == 0 && self.on_segment(p2, p1, q2) {
            return true;
        }
        if o4 == 0 && self.on_segment(p2, q1, q2) {
            return true;
        }
        false
    }

    fn on_segment(&self, p: usize, q: usize, r: usize) -> bool {
        let px = self.nodes[p].x;
        let py = self.nodes[p].y;
        let qx = self.nodes[q].x;
        let qy = self.nodes[q].y;
        let rx = self.nodes[r].x;
        let ry = self.nodes[r].y;
        qx <= px.max(rx) && qx >= px.min(rx) && qy <= py.max(ry) && qy >= py.min(ry)
    }
}

fn sign(v: f64) -> i8 {
    if v > 0.0 {
        1
    } else if v < 0.0 {
        -1
    } else {
        0
    }
}

fn point_in_triangle(
    ax: f64,
    ay: f64,
    bx: f64,
    by: f64,
    cx: f64,
    cy: f64,
    px: f64,
    py: f64,
) -> bool {
    (cx - px) * (ay - py) >= (ax - px) * (cy - py)
        && (ax - px) * (by - py) >= (bx - px) * (ay - py)
        && (bx - px) * (cy - py) >= (cx - px) * (by - py)
}

fn point_in_triangle_except_first(
    ax: f64,
    ay: f64,
    bx: f64,
    by: f64,
    cx: f64,
    cy: f64,
    px: f64,
    py: f64,
) -> bool {
    !(ax == px && ay == py) && point_in_triangle(ax, ay, bx, by, cx, cy, px, py)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Mode, Ring, Seg};

    fn rect(x0: i32, y0: i32, x1: i32, y1: i32) -> Ring {
        Ring {
            start: (x0 * TWIPS_PER_PX, y0 * TWIPS_PER_PX),
            segs: vec![
                Seg::Line((x1 * TWIPS_PER_PX, y0 * TWIPS_PER_PX)),
                Seg::Line((x1 * TWIPS_PER_PX, y1 * TWIPS_PER_PX)),
                Seg::Line((x0 * TWIPS_PER_PX, y1 * TWIPS_PER_PX)),
            ],
        }
    }

    fn mesh_area_for_fill(mesh: &Mesh, fill: u32) -> f64 {
        let mut total = 0.0;
        for tri in mesh.indices.chunks_exact(3) {
            let (i0, i1, i2) = (tri[0] as usize, tri[1] as usize, tri[2] as usize);
            assert_eq!(mesh.fills[i0], mesh.fills[i1]);
            assert_eq!(mesh.fills[i1], mesh.fills[i2]);
            if mesh.fills[i0] != fill {
                continue;
            }
            let (x0, y0) = (mesh.positions[i0 * 2] as f64, mesh.positions[i0 * 2 + 1] as f64);
            let (x1, y1) = (mesh.positions[i1 * 2] as f64, mesh.positions[i1 * 2 + 1] as f64);
            let (x2, y2) = (mesh.positions[i2 * 2] as f64, mesh.positions[i2 * 2 + 1] as f64);
            total += 0.5 * ((x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0)).abs();
        }
        total
    }

    #[test]
    fn empty_map_produces_empty_mesh() {
        let map = Map::new();
        let mesh = map.tessellate(5.0);
        assert!(mesh.positions.is_empty());
        assert!(mesh.fills.is_empty());
        assert!(mesh.indices.is_empty());
    }

    #[test]
    fn nested_hole_and_island_areas_are_exact() {
        let mut map = Map::new();
        // Outer 100x100 square (fill 1)
        map.paint(&[rect(0, 0, 100, 100)], 1, Mode::Over);
        // Inner 40x40 island (fill 2) creates a hole in fill 1 and an island of fill 2
        map.paint(&[rect(30, 30, 70, 70)], 2, Mode::Over);

        let mesh = map.tessellate(5.0);
        let a1 = mesh_area_for_fill(&mesh, 1);
        let a2 = mesh_area_for_fill(&mesh, 2);
        assert!((a1 - (10000.0 - 1600.0)).abs() < 1e-3, "fill 1 area = {a1}");
        assert!((a2 - 1600.0).abs() < 1e-3, "fill 2 area = {a2}");
    }

    #[test]
    fn multiple_holes_and_pinch_vertex() {
        let mut map = Map::new();
        map.paint(&[rect(0, 0, 100, 100)], 1, Mode::Over);
        // Two holes, one touching the outer corner at (0, 0) (pinch)
        map.paint(&[rect(0, 0, 20, 20)], 0, Mode::Erase);
        map.paint(&[rect(40, 40, 60, 60)], 0, Mode::Erase);
        map.paint(&[rect(70, 20, 90, 40)], 0, Mode::Erase);

        let mesh = map.tessellate(5.0);
        let a1 = mesh_area_for_fill(&mesh, 1);
        assert!((a1 - (10000.0 - 1200.0)).abs() < 1e-3, "fill 1 area = {a1}");
    }

    #[test]
    fn shared_curved_edge_emits_bit_identical_vertices() {
        let mut map = Map::new();
        // Two adjacent faces sharing a curved boundary
        let left = Ring {
            start: (0, 0),
            segs: vec![
                Seg::Line((50 * TWIPS_PER_PX, 0)),
                Seg::Quad((80 * TWIPS_PER_PX, 50 * TWIPS_PER_PX), (50 * TWIPS_PER_PX, 100 * TWIPS_PER_PX)),
                Seg::Line((0, 100 * TWIPS_PER_PX)),
            ],
        };
        let right = Ring {
            start: (50 * TWIPS_PER_PX, 0),
            segs: vec![
                Seg::Line((100 * TWIPS_PER_PX, 0)),
                Seg::Line((100 * TWIPS_PER_PX, 100 * TWIPS_PER_PX)),
                Seg::Line((50 * TWIPS_PER_PX, 100 * TWIPS_PER_PX)),
                Seg::Quad((80 * TWIPS_PER_PX, 50 * TWIPS_PER_PX), (50 * TWIPS_PER_PX, 0)),
            ],
        };
        map.paint(&[left], 1, Mode::Over);
        map.paint(&[right], 2, Mode::Over);

        let mesh = map.tessellate(2.0);
        let a1 = mesh_area_for_fill(&mesh, 1);
        let a2 = mesh_area_for_fill(&mesh, 2);
        // Combined area must equal the exact 100x100 square regardless of curve bulge
        assert!(
            ((a1 + a2) - 10000.0).abs() < 1e-2,
            "combined area = {} (a1={a1}, a2={a2})",
            a1 + a2
        );

        // Every curved interior vertex on fill 1 must appear bit-identically on fill 2
        let mut pts1: Vec<(u32, u32)> = Vec::new();
        let mut pts2: Vec<(u32, u32)> = Vec::new();
        for i in 0..mesh.fills.len() {
            let x = mesh.positions[i * 2];
            let y = mesh.positions[i * 2 + 1];
            if x > 50.0 && x < 100.0 && y > 0.0 && y < 100.0 {
                let key = (x.to_bits(), y.to_bits());
                if mesh.fills[i] == 1 {
                    pts1.push(key);
                } else if mesh.fills[i] == 2 {
                    pts2.push(key);
                }
            }
        }
        assert!(!pts1.is_empty(), "expected curved interior vertices");
        pts1.sort();
        pts2.sort();
        assert_eq!(pts1, pts2, "shared curved edge vertices must be bit-identical");
    }
}
