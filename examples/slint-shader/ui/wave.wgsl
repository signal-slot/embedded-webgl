// Waves that spread from `center` bend the picture of the page; `strength`
// 0 leaves it as it is.  Thin dark lines run over it.
fn effect(pos: vec2<f32>) -> vec4<f32> {
    let from_center = pos - center;
    let distance = length(from_center);
    let wave = sin(distance * 0.08 - time * 0.005) * exp(-distance * 0.006) * strength;
    let bent = clamp(pos + from_center / max(distance, 0.001) * wave * 10.0, vec2(0.0), vec2(width, height));
    let color = sample_element(content, bent);
    let line = 1.0 - 0.25 * strength * step(0.5, fract(pos.y * 0.25));
    return vec4(color.rgb * (1.0 + wave * 0.2) * line, color.a);
}
