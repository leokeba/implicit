#version 300 es
precision highp float;

out vec4 fragColor;

in vec2 vUv;

__ENGINE_UNIFORMS_GLSL__

__SDF_PRIMITIVES_GLSL__

__UTILS_GLSL__

__SCENE_GLSL__

__RAYMARCH_GLSL__

__ENVIRONMENT_GLSL__

__MATERIALS_GLSL__

__PICK_GLSL__

void main() {
#ifdef IMPLICIT_PICK
    // Pick readback draws one pixel standing in for the canvas pixel uPickPixel.
    vec2 fragCoord = uPickMode == 1 ? uPickPixel : gl_FragCoord.xy;
#else
    vec2 fragCoord = gl_FragCoord.xy;
#endif
    vec2 uv = (fragCoord / uResolution.xy) * 2.0 - 1.0;

    vec3 ro = uCameraPos;
    vec3 target = uCameraTarget;
    vec3 forward = normalize(target - ro);
    vec3 right = normalize(cross(vec3(0.0, 1.0, 0.0), forward));
    vec3 up = cross(forward, right);
    float aspect = uResolution.x / uResolution.y;
    // The focal length frames the shorter side, so portrait viewports keep
    // the model's full width instead of cropping it.
    float focal = uFocalLength * min(aspect, 1.0);
    vec3 rd = normalize(forward * focal + right * (uv.x * aspect) + up * uv.y);

    vec3 hitPos = vec3(0.0);
    float t = raymarch(ro, rd, hitPos);

#ifdef IMPLICIT_PICK
    int pickedStep = t > 0.0 ? mapSceneStep(hitPos) : -1;
    if (uPickMode == 1) {
        // Red: the pick index + 1 (0 for an unnamed surface), green: whether the ray hit.
        fragColor = vec4(float(pickedStep + 1) / 255.0, t > 0.0 ? 1.0 : 0.0, 0.0, 1.0);
        return;
    }
#endif

    vec3 color;
    if (t > 0.0) {
        vec3 normal = estimateNormal(hitPos);
        vec3 lightDir = normalize(0.55 * right + 0.75 * up - 0.65 * forward);
        color = shadeByMode(uViewMode, hitPos, normal, rd, lightDir);
#ifdef IMPLICIT_PICK
        float mark = pickMark(pickedStep);
        float hovered = mod(mark, 2.0);
        float selected = step(1.5, mark);
        color = mix(color, vec3(1.0, 0.58, 0.16), 0.45 * selected);
        color = mix(color, vec3(0.35, 0.75, 1.0), 0.3 * hovered);
#endif
    } else {
        if (uViewMode == 2) {
            color = sampleEnvironment(rd);
        } else {
            float bg = 0.25 + 0.75 * pow(1.0 - max(rd.y, -0.2), 2.0);
            vec3 darkNear = vec3(0.03, 0.05, 0.1);
            vec3 darkFar = vec3(0.09, 0.12, 0.2);
            vec3 lightNear = vec3(0.77, 0.83, 0.92);
            vec3 lightFar = vec3(0.9, 0.94, 0.98);
            vec3 nearColor = mix(darkNear, lightNear, uUiLightTheme);
            vec3 farColor = mix(darkFar, lightFar, uUiLightTheme);
            color = mix(nearColor, farColor, bg);
        }
    }

    // No ambient uTime pulse here: reading uTime in shared code would mark
    // every scene animated and force continuous rendering. Scenes that use
    // uTime themselves still animate at full rate.
    fragColor = vec4(color, 1.0);
}
