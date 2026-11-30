---
name: image-gen
description: Generate raster images - illustrations, covers, hero art, photos, textures - through Codex's built-in image_gen tool, briefed and judged the way a professional visual designer would, and saved where the project needs them. Use whenever a task needs a new bitmap image or a new piece in an existing illustration series, such as an article cover, a hero image, or a mascot pose, even if the user only says "make an image" or "畫一張圖".
---

# Image gen

A generated image is only as good as its brief and the eye that picks it. Brief it like a visual designer, generate a few takes, judge them at the size people will see them, and keep the one that does the job.

`GEN` means `python3 <this skill's folder>/scripts/generate.py`.

## When not to use it

- Diagrams, charts, icons, and anything with exact data or text: draw them in SVG or HTML, which stay sharp and correct.
- Screenshots of a real product: capture the product. A generated interface is a fake.

## Generate

`GEN --out <path>.png --prompt "<brief>" [--ref <image>]... [--variants 3]` saves each take at the path (`<name>-v1.png` ... with `--variants`) and prints the paths. Each take is a separate image_gen call through the Codex CLI, so it uses the user's Codex plan, not paid API credit, and takes one to two minutes; codex is stopped after 10 minutes per take, or `--timeout <seconds>`. A landscape brief comes back near 16:9 (1672x941), a square one at 1254x1254. It refuses to overwrite a file without `--force`.

## Brief it like a visual designer

Write the brief in this order, in plain sentences:

1. **Job.** Where the image appears, at what size, next to what, and the one thing a viewer should get from it in a second. A cover seen as a thumbnail on a phone needs one big shape, not detail.
2. **One idea.** A single visual metaphor for the subject, with one focal point. Two ideas in one image read as neither.
3. **Style.** For a piece in an existing series, pass one or two earlier pieces with `--ref` and name what must carry over in words too: medium, texture, line quality, lighting, level of detail, recurring motifs. Without a series, name the medium and its references exactly ("risograph print, two inks, visible grain"), never "nice" or "modern".
4. **Color.** Name a dominant background, one or two supporting colors, and one accent, as hex values or precise names. Check that the accent stands out against the background and that the image holds up beside the page it sits on.
5. **Composition.** Where the subject sits, where the empty space is, and the crop: keep everything that matters inside the middle 80%, so a crop to the final aspect cuts nothing.
6. **Avoid.** No text, letters, numbers, logos, or watermarks unless the image must carry words, because models misspell them; set words in code over the image instead. Add anything the series never does.

## Judge and finish

1. Generate three takes for anything that matters.
2. Look at each one, at full size and at the size it will be shown: the focal point reads at a glance, the style matches the references side by side, and nothing is off (warped shapes, extra limbs, stray letters, muddy contrast, a subject the crop cuts).
3. Keep the best. When none is right, change one thing in the brief and generate again; do not keep a take that needs explaining.
4. Crop and resize it to the exact size the page uses with the project's own image pipeline, keeping the full-size original for responsive sizes. Save it under a descriptive name where the project keeps images, and delete the discarded takes.
5. Keep the final brief beside the work's notes, so the next piece in the series can reuse it.
