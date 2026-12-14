// The light-trap benchmark (OPTICS-PLAN.md, Phase 1d): a closed-bottom
// cylinder whose top closes along a 45° shoulder into a short neck. The
// neck's opening is the aperture the light leaves through. Printable in vase
// mode: the wall is one bead, the floor comes from the solid bottom layers,
// and the top of the neck is open because the cap lies on the print limit.
//
// Dimensions are uniforms in millimetres; scene units are mm / uScale with
// y running from -1 (the bed) to +1 (the top of the neck), as set by
// preprocess() in scene.ts.

// Distance to the profile in the (radius, height) half-plane, mm; negative
// inside. The polygon is the profile mirrored across the axis: with the axis
// as an edge instead, the axis itself would read as a surface.
float lightTrapProfile(vec2 q, float bodyRadius, float aperture, float height, float neck) {
    float neckBase = height - neck;
    float shoulderBase = neckBase - (bodyRadius - aperture);
    vec2 v[8];
    v[0] = vec2(-bodyRadius, 0.0);
    v[1] = vec2(bodyRadius, 0.0);
    v[2] = vec2(bodyRadius, shoulderBase);
    v[3] = vec2(aperture, neckBase);
    v[4] = vec2(aperture, height);
    v[5] = vec2(-aperture, height);
    v[6] = vec2(-aperture, neckBase);
    v[7] = vec2(-bodyRadius, shoulderBase);
    float d = dot(q - v[0], q - v[0]);
    float s = 1.0;
    for (int i = 0, j = 7; i < 8; j = i, i++) {
        vec2 e = v[j] - v[i];
        vec2 w = q - v[i];
        vec2 b = w - e * clamp(dot(w, e) / dot(e, e), 0.0, 1.0);
        d = min(d, dot(b, b));
        bvec3 c = bvec3(q.y >= v[i].y, q.y < v[j].y, e.x * w.y > e.y * w.x);
        if (all(c) || all(not(c))) {
            s = -s;
        }
    }
    return s * sqrt(d);
}

float mapScene(vec3 p) {
    float height = uTrapHeightMm;
    float bodyRadius = 0.5 * uTrapBodyDiameterMm;
    // The aperture cannot be wider than the body.
    float aperture = min(0.5 * uTrapApertureMm, bodyRadius - 1.0);
    // Keep the shoulder above the floor, whatever the sliders say.
    float neck = min(uTrapNeckMm, height - (bodyRadius - aperture) - 1.0);
    vec3 mm = vec3(p.x, p.y + 1.0, p.z) * uScale;
    return lightTrapProfile(vec2(length(mm.xz), mm.y), bodyRadius, aperture, height, neck) / uScale;
}
