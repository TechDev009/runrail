# Runrail launch video source

This isolated Remotion project renders the 30-second Runrail 0.2.0 demo. It is
not part of the Runrail runtime package.

## Re-render

From the repository root:

    npm install --prefix launch-video
    npm run --prefix launch-video render
    npm run --prefix launch-video poster
    npm run --prefix launch-video still:hook
    npm run --prefix launch-video still:reveal
    npm run --prefix launch-video still:backends
    npm run --prefix launch-video still:providers
    npm run --prefix launch-video still:controls
    npm run --prefix launch-video still:replay

The composition is 1920x1080 at 30 fps. It uses the local Runrail mark, a
generated graphite rail cover, Space Grotesk, and JetBrains Mono. The replay
scene displays an excerpt from a successful local replay command; temporary
session metadata is omitted.

The package pins Remotion 4.0.539 and overrides its transitive Zod dependency
to 4.6.7 to resolve the current npm advisory. Remotion reports that Zod
alignment differs from its tested 4.5.4 pin, but the render and still commands
complete successfully.
