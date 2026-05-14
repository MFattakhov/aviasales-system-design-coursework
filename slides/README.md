# granite -- slide deck

12-slide presentation of the granite design doc (~8 min talk).

## Run

```bash
bun install
bun run dev          # serves http://localhost:4173/
bun run shoot        # captures all 12 slides to ./screenshots/
SLIDES=5,6 bun run shoot   # only specific slides
```

## Keyboard

| key | action |
| --- | --- |
| `->` `space` | next slide |
| `<-` | previous |
| `p` | toggle autoplay (8 min total) |
| `s` | toggle HUD for clean view |
| `g` | jump to slide # |
| `r` | reset talk timer |
| `Home` `End` | first / last |

## Files

- `index.html` -- all 12 slides
- `styles.css` -- granite editorial-brutalist theme
- `app.js`     -- slide engine, histogram, Chart.js donut
- `server.ts`  -- tiny Bun static server
- `screenshot.ts` -- Playwright capture pipeline
