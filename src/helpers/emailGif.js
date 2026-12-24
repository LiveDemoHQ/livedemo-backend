// ffmpeg arguments for the email GIF ("Copy for email" in the editor's Share menu).
// Older Outlook desktop versions show only the first frame of a GIF, so frame 1 is a thumbnail of the demo
// with a play button drawn on it, held briefly before the demo plays. 600 px wide is the usual email body width;
// a short clip, low fps and a 128-colour palette keep the file small enough for inboxes.

export const EMAIL_GIF = {
    width: 600,
    fps: 8,
    maxSeconds: 24,
    // Thumbnail comes from 1 s in: the autoplay recording opens on step 1 after its loading frames
    thumbAtFrame: 8,
    holdFrames: 10,
    buttonRatio: 0.16
}

// Play button: dark translucent disc with a white triangle, drawn with geq so no image asset ships.
// Quoted expressions keep their commas out of the filtergraph parser.
function playButtonSource(size, fps) {
    const inCircle = `lte(hypot(X-W/2,Y-H/2),W/2-1)`
    const inTriangle = `gte(X/W,0.38)*lte(abs(Y/H-0.5),(0.72-X/W)*0.8235)`
    const channel = `'if(${inTriangle},255,24)'`
    return `color=c=black:s=${size}x${size}:r=${fps}:d=1,format=rgba,` +
        `geq=r=${channel}:g=${channel}:b=${channel}:a='if(${inCircle},if(${inTriangle},255,190),0)'`
}

export function emailGifArgs(input, output, options = {}) {
    const { width, fps, maxSeconds, thumbAtFrame, holdFrames, buttonRatio } = { ...EMAIL_GIF, ...options }
    const button = Math.max(48, Math.round((width * buttonRatio) / 2) * 2)
    const filter = [
        `[0:v]fps=${fps},scale=${width}:-2:flags=lanczos,setsar=1,split=2[clip][still]`,
        `[still]trim=start_frame=${thumbAtFrame}:end_frame=${thumbAtFrame + 1},setpts=PTS-STARTPTS[frame]`,
        `${playButtonSource(button, fps)}[button]`,
        `[frame][button]overlay=(W-w)/2:(H-h)/2:shortest=1,loop=loop=${holdFrames - 1}:size=1:start=0,setpts=N/${fps}/TB[thumb]`,
        `[clip]setpts=PTS-STARTPTS[rest]`,
        `[thumb][rest]concat=n=2:v=1:a=0,split=2[a][b]`,
        `[a]palettegen=max_colors=128:stats_mode=diff[palette]`,
        `[b][palette]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle`
    ].join(';')
    return ['-y', '-t', String(maxSeconds), '-i', input, '-filter_complex', filter, '-loop', '0', output]
}
