# Direct a shot

**Default animation direction**

The animation should feel like a beautifully crafted, interactive digital toy coming to life. Bright, friendly, tactile, and full of magical little surprises. Every movement should feel intentional, every interaction satisfying, and every transition effortless. Combine premium UI motion design, playful spring physics, expressive micro-interactions, dynamic infographics, and stylized 3D animation into a seamless visual storytelling experience. Keep the animation density consistently high, while maintaining exceptional clarity and comfortable readability.

## Make the toy feel alive

- Build a chain of causes. A button sinks, its shadow closes, a meter wakes, a seed grows and the flower blinks. Show what each action changed. Script the interaction on the timeline so the video works without input.
- Keep activity flowing by handing attention from one movement to the next. Let the next response start as the previous one settles. During a reading hold, keep text steady and let a small highlight travel, a leaf sway or a character react at the edge.
- Give objects weight. Compress briefly on contact, overshoot once and settle. Keep light direction consistent as the object turns. Separate foreground and background with parallax, contact shadows and occlusion. Drive the number and chart from the same clamped value. Let the housing spring while the measurement stays accurate.
- Plan one delightful surprise earned by the story. Invent a different object, material and response for each brief. Match the audience and respect explicit brand, accessibility and tone constraints.

See [Bloom](../examples/motion/studies/Garden.tsx) for a complete five-second example.

Before coding, finish “The viewer sees ___ become ___ and understands ___.” Choose a detail from the material to motivate that movement.

## Make three decisions

1. **Design the landing first.** At the smallest viewing size, make a still with one obvious subject, one supporting detail and space for the eye to rest. Check the actual copy, faces, background contrast, safe margins and caption area. Give the brightest color or strongest contrast to the part that changes meaning.
2. **Pick a visual idea.** Consider two different verbs, such as gather versus unfold. Pick the one that explains the change. Carry a recognizable shape, direction or color through the cut. If the last title bounced into place, let this one emerge from the action or start already visible. A new palette alone gives the same choreography.
3. **Write a short beat map.** Mark what starts the action, where attention moves, when the answer lands and how long it stays readable. Work back from the word, musical accent or cut. Start a heavy movement early so its impact lands on the beat. Use a quick attack and slower settle for a light tap. Let a secondary response trail the lead. Keep the next subject still until the eye reaches it.

For a 48-frame reveal at 24 fps, try frames 0–5 for a small pullback, 6–18 for the change, 19–25 for one response and 26–47 to read. Adjust to the words and the edit. If a long line needs longer, reveal it earlier or give it another shot.

## Choose one starting point

- **Voice.** Echo one stressed word with `typeWave`. Keep connected scripts intact. For timed highlights, use scene kinetic text.
- **Organization.** Match identities with `reflow`. Paint the lead last and bend other paths away from it.
- **Impact.** Pair `pulse` and a short `burst`. Aim the spray along the gesture.
- **Transformation.** Draw an SVG path and morph matching points with Anime.js. Check winding and starting points if the midpoint twists.
- **Scale.** Pull back from a detail to reveal its context. For real depth, move the Three camera around a steady target.
- **Sound.** Map bounded RMS to one property or trigger an accent on a declared beat. A shader can ripple just the reflection. Check silence, peaks and mask edges.

For sampled poses and editable examples run `opencut skills show --reference references/recipes.md`. For Anime.js, scenes, audio, Three or shaders, use `references/graphics.md` with the same command and read the relevant heading. Reuse the mechanism and draw artwork specific to this story.

## Review the motion

Preview the setup, maximum overlap, landing and last visible frame with `opencut preview frame edit.video.ts --frame 18 -o crossing.png`. Render a short test and watch at delivery speed across the cut, with sound if present. Stills miss awkward pauses. If you only sampled frames, report that limit.

- Show the goal before the reward. A locked badge makes three arriving stars meaningful. Reserve space for the outcome so a counter need not move just as the viewer starts reading it.
- If everything arrives together, start with the subject and delay one supporting action. If the response steals focus, reduce its travel or contrast before adding effects.
- If the shot feels sluggish, move the impact earlier and keep the reading time. If it feels frantic, remove a competing movement and compare again.
- If the eye loses the subject, keep its position or color continuous, change draw order or reverse the arc. When one shape becomes text, clear the old strokes from each letter’s path before it rises. Inspect the first and last letters separately. A busy reveal can hide a late rush to fit the last word.
- Test the longest copy and the real crop. Seek backward across the transition and compare a repeated frame. Revisit the shot in context after each meaningful change.
