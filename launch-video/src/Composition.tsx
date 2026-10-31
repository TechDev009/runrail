import "@fontsource/space-grotesk/500.css";
import "@fontsource/space-grotesk/700.css";
import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/500.css";
import type { CSSProperties, ReactNode } from "react";
import {
  AbsoluteFill,
  Easing,
  Img,
  Sequence,
  interpolate,
  spring,
  staticFile,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";

const C = {
  bg: "#090B0A",
  panel: "#121613",
  panelTop: "#171C18",
  text: "#F2F1E9",
  muted: "#969D95",
  green: "#B7F47D",
  warm: "#F4D6A2",
  rule: "rgba(242,241,233,0.17)",
};
const DISPLAY = "Space Grotesk, sans-serif";
const MONO = '"JetBrains Mono", monospace';
const EASE = Easing.bezier(0.16, 1, 0.3, 1);
const blur = (n: number) => "blur(" + n + "px)";
const xy = (x: number, y: number) => x + "px " + y + "px";
const scaleXY = (x: number, y: number) => String(x) + " " + String(y);

const Shell: React.FC<{ children: ReactNode; image?: boolean }> = ({
  children,
  image = false,
}) => {
  const frame = useCurrentFrame();
  const { durationInFrames } = useVideoConfig();
  const travel = interpolate(frame, [0, 150], [0, 220], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
    easing: Easing.inOut(Easing.sin),
  });
  return (
    <AbsoluteFill
      style={{
        backgroundColor: C.bg,
        scale: interpolate(frame, [0, durationInFrames], [1.005, 1.018], {
          extrapolateLeft: "clamp",
          extrapolateRight: "clamp",
          easing: EASE,
        }),
      }}
    >
      {image ? (
        <Img
          src={staticFile("runrail-cover.png")}
          style={{ width: "100%", height: "100%", objectFit: "cover" }}
        />
      ) : null}
      <AbsoluteFill
        style={{
          background: image
            ? "linear-gradient(90deg, rgba(7,9,8,0.96), rgba(7,9,8,0.78) 42%, rgba(7,9,8,0.2)), linear-gradient(0deg, rgba(7,9,8,0.5), transparent 45%)"
            : "radial-gradient(ellipse at 80% 14%, rgba(183,244,125,0.06), transparent 31%), linear-gradient(148deg, #111512, #090B0A 48%, #0D100E)",
        }}
      />
      <svg
        width="1920"
        height="1080"
        viewBox="0 0 1920 1080"
        style={{ position: "absolute", inset: 0, opacity: 0.8 }}
      >
        <path
          d="M-180 1040 L840 650 L1440 150 L2050 32"
          fill="none"
          stroke={C.rule}
          strokeWidth="2"
        />
        <path
          d="M-90 1110 L920 700 L1510 192 L2090 72"
          fill="none"
          stroke={C.rule}
          strokeWidth="2"
        />
        <path
          d="M-180 1040 L840 650 L1440 150 L2050 32"
          fill="none"
          stroke={C.green}
          strokeWidth="3"
          strokeDasharray="118 1960"
          strokeDashoffset={-travel}
          opacity={0.35 + Math.sin(frame / 14) * 0.14}
          style={{ filter: "drop-shadow(0 0 9px rgba(183,244,125,0.5))" }}
        />
      </svg>
      {children}
      <div
        style={{
          position: "absolute",
          left: 150,
          right: 150,
          bottom: 54,
          display: "flex",
          justifyContent: "space-between",
          color: C.muted,
          fontFamily: MONO,
          fontSize: 16,
          letterSpacing: "0.08em",
          opacity: interpolate(frame, [8, 20], [0, 0.74], {
            extrapolateLeft: "clamp",
            extrapolateRight: "clamp",
            easing: EASE,
          }),
        }}
      >
        <span>RUNRAIL / 0.2.0</span>
        <span>LOCAL-FIRST AGENT CONTROL</span>
      </div>
    </AbsoluteFill>
  );
};

const Reveal: React.FC<{
  children: ReactNode;
  delay?: number;
  duration?: number;
  style?: CSSProperties;
}> = ({ children, delay = 0, duration = 18, style }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const progress = interpolate(frame, [delay, delay + duration], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
    easing: EASE,
  });
  const bounce = spring({
    frame: frame - delay,
    fps,
    config: { damping: 22, stiffness: 180, mass: 0.72 },
  });
  const lift = interpolate(frame, [delay, delay + duration], [28, 0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
    easing: EASE,
  });
  return (
    <div
      style={{
        opacity: progress,
        translate: xy(0, lift),
        scale: 0.96 + bounce * 0.04,
        filter: blur((1 - progress) * 9),
        ...style,
      }}
    >
      {children}
    </div>
  );
};

const Eyebrow: React.FC<{ children: ReactNode; color?: string }> = ({
  children,
  color = C.green,
}) => (
  <div
    style={{
      color,
      fontFamily: MONO,
      fontSize: 18,
      letterSpacing: "0.12em",
      lineHeight: 1.4,
    }}
  >
    {children}
  </div>
);

const Hook: React.FC = () => {
  const frame = useCurrentFrame();
  return (
    <Shell image>
      <Reveal
        delay={3}
        duration={14}
        style={{
          position: "absolute",
          left: 150,
          top: 132,
          display: "flex",
          alignItems: "center",
          gap: 16,
        }}
      >
        <Img
          src={staticFile("runrail-mark.png")}
          style={{ width: 66, height: 66, objectFit: "contain" }}
        />
        <Eyebrow>RUNRAIL / 0.2.0</Eyebrow>
      </Reveal>
      <Reveal
        delay={10}
        duration={20}
        style={{
          position: "absolute",
          left: 150,
          top: 340,
          width: 990,
          color: C.text,
          fontFamily: DISPLAY,
          fontSize: 88,
          fontWeight: 500,
          letterSpacing: "-0.045em",
          lineHeight: 1.06,
        }}
      >
        <div>Agents can move fast.</div>
        <div>
          Your repo needs <span style={{ color: C.green }}>rails.</span>
        </div>
      </Reveal>
      <Reveal
        delay={32}
        duration={16}
        style={{
          position: "absolute",
          right: 170,
          bottom: 176,
          width: 590,
          padding: "22px 28px",
          border: "1px solid rgba(242,241,233,0.2)",
          borderRadius: 13,
          background: "rgba(9,11,10,0.72)",
          boxShadow: "0 28px 90px rgba(0,0,0,0.4)",
          color: C.text,
          fontFamily: MONO,
          fontSize: 22,
        }}
      >
        <span style={{ color: C.muted }}>~/work/project $ </span>
        runrail run --backend native
        <span style={{ color: C.green, opacity: frame % 30 < 17 ? 1 : 0.18 }}>
          {" "}
          _
        </span>
      </Reveal>
    </Shell>
  );
};

const ProductReveal: React.FC = () => {
  const frame = useCurrentFrame();
  const draw = interpolate(frame, [8, 82], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
    easing: EASE,
  });
  return (
    <Shell image>
      <div style={{ position: "absolute", left: 150, top: 192 }}>
        <Reveal delay={2} duration={15}>
          <Eyebrow>THE LOCAL-FIRST HARNESS</Eyebrow>
        </Reveal>
        <Reveal
          delay={8}
          duration={20}
          style={{
            marginTop: 30,
            color: C.text,
            fontFamily: DISPLAY,
            fontSize: 94,
            fontWeight: 500,
            lineHeight: 1.03,
            letterSpacing: "-0.055em",
          }}
        >
          <div>One harness.</div>
          <div style={{ color: C.green }}>Every coding agent.</div>
        </Reveal>
      </div>
      <Reveal
        delay={24}
        duration={16}
        style={{
          position: "absolute",
          right: 170,
          top: 356,
          width: 340,
          color: C.muted,
          fontFamily: MONO,
          fontSize: 21,
          lineHeight: 1.9,
        }}
      >
        native loop
        <br />
        existing tools
        <br />
        shared controls
      </Reveal>
      <div
        style={{
          position: "absolute",
          left: 150,
          right: 150,
          bottom: 190,
          height: 2,
          background: C.green,
          transformOrigin: "left center",
          scale: scaleXY(draw, 1),
          boxShadow: "0 0 18px rgba(183,244,125,0.42)",
        }}
      />
      <Img
        src={staticFile("runrail-mark.png")}
        style={{
          position: "absolute",
          right: 150,
          top: 150,
          width: 110,
          height: 110,
          objectFit: "contain",
          opacity: interpolate(frame, [20, 38], [0, 0.95], {
            extrapolateLeft: "clamp",
            extrapolateRight: "clamp",
            easing: EASE,
          }),
        }}
      />
    </Shell>
  );
};

const BACKENDS = [
  ["native", "Runrail agent loop"],
  ["pi", "Pi native experience"],
  ["claude-code", "Claude Code adapter"],
  ["codex", "Codex adapter"],
  ["copilot", "Agent Client Protocol"],
  ["opencode", "Agent Client Protocol"],
  ["gemini", "Agent Client Protocol"],
  ["goose", "Agent Client Protocol"],
  ["replay", "deterministic replay"],
] as const;

const Backends: React.FC = () => {
  const frame = useCurrentFrame();
  return (
    <Shell>
    <div style={{ position: "absolute", left: 150, top: 130 }}>
      <Reveal delay={2} duration={14}>
        <Eyebrow>ONE ENGINE / MANY RUNTIMES</Eyebrow>
      </Reveal>
      <Reveal delay={8} duration={18}>
        <div
          style={{
            marginTop: 26,
            color: C.text,
            fontFamily: DISPLAY,
            fontSize: 64,
            letterSpacing: "-0.045em",
          }}
        >
          Choose how work runs.
        </div>
      </Reveal>
      <Reveal delay={17} duration={16}>
        <div
          style={{
            marginTop: 18,
            color: C.green,
            fontFamily: MONO,
            fontSize: 20,
          }}
        >
          $ runrail backends --json
        </div>
      </Reveal>
    </div>
    <div
      style={{
        position: "absolute",
        left: 150,
        top: 375,
        width: 1190,
        display: "grid",
        gridTemplateColumns: "repeat(3, 1fr)",
        columnGap: 38,
        rowGap: 21,
      }}
    >
      {BACKENDS.map(([name, detail], index) => {
        const delay = 23 + index * 5;
        const visible = interpolate(frame, [delay, delay + 18], [0, 1], {
          extrapolateLeft: "clamp",
          extrapolateRight: "clamp",
          easing: EASE,
        });
        const y = interpolate(frame, [delay, delay + 18], [24, 0], {
          extrapolateLeft: "clamp",
          extrapolateRight: "clamp",
          easing: EASE,
        });
        const core = name === "native" || name === "replay";
        return (
          <div
            key={name}
            style={{
              minHeight: 103,
              borderTop:
                "1px solid " +
                (core ? "rgba(183,244,125,0.55)" : "rgba(242,241,233,0.17)"),
              paddingTop: 13,
              opacity: visible,
              translate: xy(0, y),
              filter: blur((1 - visible) * 7),
            }}
          >
            <div
              style={{
                color: core ? C.green : C.text,
                fontFamily: MONO,
                fontSize: 26,
              }}
            >
              {name}
            </div>
            <div
              style={{
                marginTop: 7,
                color: C.muted,
                fontFamily: DISPLAY,
                fontSize: 18,
              }}
            >
              {detail}
            </div>
          </div>
        );
      })}
    </div>
    <Reveal
      delay={52}
      duration={18}
      style={{
        position: "absolute",
        right: 150,
        top: 424,
        width: 280,
        borderLeft: "2px solid " + C.green,
        paddingLeft: 23,
        color: C.muted,
        fontFamily: MONO,
        fontSize: 18,
        lineHeight: 1.7,
      }}
    >
      Capabilities vary by adapter. Inspect the registry before a run.
    </Reveal>
  </Shell>
  );
};

const PROVIDERS = [
  {
    title: "RUNRAIL ADAPTERS",
    items: ["OpenAI", "Anthropic", "OpenAI-compatible", "xAI / Grok"],
    note: "protocol adapters",
    color: C.green,
  },
  {
    title: "CALLER-OWNED",
    items: ["Google", "Vertex AI", "Amazon Bedrock", "llama.cpp"],
    note: "identity and credentials stay yours",
    color: C.warm,
  },
] as const;

const Providers: React.FC = () => {
  const frame = useCurrentFrame();
  const divider = interpolate(frame, [10, 90], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
    easing: EASE,
  });
  return (
    <Shell>
      <Reveal delay={2} duration={16}>
        <div style={{ position: "absolute", left: 150, top: 104 }}>
          <Eyebrow>PROVIDER CHOICE STAYS EXPLICIT</Eyebrow>
        </div>
      </Reveal>
      <Reveal delay={7} duration={19}>
        <div
          style={{
            position: "absolute",
            left: 150,
            top: 150,
            color: C.text,
            fontFamily: DISPLAY,
            fontSize: 62,
            letterSpacing: "-0.04em",
          }}
        >
          Know who owns each connection.
        </div>
      </Reveal>
      <div
        style={{
          position: "absolute",
          left: 150,
          right: 150,
          top: 340,
          display: "grid",
          gridTemplateColumns: "1fr 1fr",
          columnGap: 115,
        }}
      >
        {PROVIDERS.map((group, groupIndex) => (
          <div key={group.title}>
            <Reveal delay={18 + groupIndex * 7} duration={18}>
              <Eyebrow color={group.color}>{group.title}</Eyebrow>
            </Reveal>
            <div style={{ marginTop: 28 }}>
              {group.items.map((item, index) => {
                const delay = 26 + groupIndex * 9 + index * 7;
                const progress = interpolate(
                  frame,
                  [delay, delay + 16],
                  [0, 1],
                  {
                    extrapolateLeft: "clamp",
                    extrapolateRight: "clamp",
                    easing: EASE,
                  },
                );
                const x = interpolate(frame, [delay, delay + 16], [24, 0], {
                  extrapolateLeft: "clamp",
                  extrapolateRight: "clamp",
                  easing: EASE,
                });
                return (
                  <div
                    key={item}
                    style={{
                      height: 68,
                      display: "flex",
                      alignItems: "center",
                      borderBottom: "1px solid " + C.rule,
                      opacity: progress,
                      translate: xy(groupIndex === 0 ? -x : x, 0),
                      filter: blur((1 - progress) * 7),
                      color: C.text,
                      fontFamily: DISPLAY,
                      fontSize: 29,
                    }}
                  >
                    <span
                      style={{
                        width: 9,
                        height: 9,
                        marginRight: 19,
                        borderRadius: "50%",
                        background: group.color,
                        boxShadow: "0 0 16px " + group.color + "80",
                      }}
                    />
                    {item}
                  </div>
                );
              })}
            </div>
            <div
              style={{
                marginTop: 18,
                color: C.muted,
                fontFamily: MONO,
                fontSize: 16,
              }}
            >
              {group.note}
            </div>
          </div>
        ))}
      </div>
      <div
        style={{
          position: "absolute",
          left: "50%",
          top: 330,
          width: 2,
          height: 520,
          background: C.rule,
          transformOrigin: "center top",
          scale: scaleXY(1, divider),
        }}
      />
      <Reveal
        delay={40}
        duration={18}
        style={{
          position: "absolute",
          left: 150,
          bottom: 142,
          color: C.muted,
          fontFamily: MONO,
          fontSize: 19,
        }}
      >
        Provider accounts and credentials remain caller- or desktop-owned.
      </Reveal>
    </Shell>
  );
};

const STEPS = [
  ["Workspace policy", "paths / environment / timeouts"],
  ["Approval", "review sensitive actions"],
  ["Verification", "checks + bounded repair"],
  ["Evidence", "steps / digests / results"],
] as const;

const ControlLoop: React.FC = () => {
  const frame = useCurrentFrame();
  const path = interpolate(frame, [10, 65], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
    easing: EASE,
  });
  const pulseX = interpolate(frame, [10, 65], [230, 1352], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
    easing: EASE,
  });
  return (
    <Shell>
      <Reveal delay={1} duration={16}>
        <div style={{ position: "absolute", left: 150, top: 104 }}>
          <Eyebrow>THE SHARED CONTROL LOOP</Eyebrow>
        </div>
      </Reveal>
      <Reveal delay={7} duration={18}>
        <div
          style={{
            position: "absolute",
            left: 150,
            top: 150,
            color: C.text,
            fontFamily: DISPLAY,
            fontSize: 62,
            letterSpacing: "-0.045em",
          }}
        >
          Every run stays reviewable.
        </div>
      </Reveal>
      <div
        style={{
          position: "absolute",
          left: 230,
          right: 230,
          top: 540,
          height: 2,
          background: C.rule,
          transformOrigin: "left center",
          scale: scaleXY(path, 1),
        }}
      />
      <div
        style={{
          position: "absolute",
          left: pulseX,
          top: 531,
          width: 20,
          height: 20,
          borderRadius: "50%",
          background: C.green,
          boxShadow: "0 0 28px rgba(183,244,125,0.9)",
          opacity: path,
          scale: 0.82 + path * 0.18,
        }}
      />
      <div
        style={{
          position: "absolute",
          left: 230,
          right: 230,
          top: 390,
          display: "grid",
          gridTemplateColumns: "repeat(4, 1fr)",
          gap: 38,
        }}
      >
        {STEPS.map(([title, detail], index) => {
          const delay = 14 + index * 12;
          const progress = interpolate(frame, [delay, delay + 17], [0, 1], {
            extrapolateLeft: "clamp",
            extrapolateRight: "clamp",
            easing: EASE,
          });
          const y = interpolate(frame, [delay, delay + 17], [18, 0], {
            extrapolateLeft: "clamp",
            extrapolateRight: "clamp",
            easing: EASE,
          });
          return (
            <div
              key={title}
              style={{
                position: "relative",
                height: 300,
                opacity: progress,
                translate: xy(0, y),
                filter: blur((1 - progress) * 8),
              }}
            >
              <div
                style={{
                  position: "absolute",
                  left: 0,
                  top: 142,
                  width: 14,
                  height: 14,
                  borderRadius: "50%",
                  background: index === 3 ? C.green : C.warm,
                  boxShadow:
                    index === 3
                      ? "0 0 18px rgba(183,244,125,0.65)"
                      : "0 0 14px rgba(244,214,162,0.32)",
                }}
              />
              <div
                style={{
                  position: "absolute",
                  left: 0,
                  top: index % 2 === 0 ? 0 : 190,
                  color: C.text,
                  fontFamily: DISPLAY,
                  fontSize: 26,
                  fontWeight: 500,
                  lineHeight: 1.15,
                }}
              >
                {title}
              </div>
              <div
                style={{
                  position: "absolute",
                  left: 0,
                  top: index % 2 === 0 ? 48 : 238,
                  marginTop: 12,
                  color: C.muted,
                  fontFamily: MONO,
                  fontSize: 16,
                  lineHeight: 1.6,
                }}
              >
                {detail}
              </div>
            </div>
          );
        })}
      </div>
      <Reveal
        delay={34}
        duration={18}
        style={{
          position: "absolute",
          left: 150,
          bottom: 144,
          color: C.muted,
          fontFamily: MONO,
          fontSize: 18,
        }}
      >
        Paths, capabilities, approvals, and environment policy fail closed.
      </Reveal>
    </Shell>
  );
};

const OUTPUT = [
  "{",
  '  "backend": "replay",',
  '  "status": "succeeded",',
  '  "repairAttempts": 0,',
  '  "events": [',
  '    "session.started", "turn.started",',
  '    "assistant.message", "session.completed"',
  "  ]",
  "}",
] as const;

const Replay: React.FC = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const open = spring({
    frame: frame - 2,
    fps,
    config: { damping: 20, stiffness: 160, mass: 0.8 },
  });
  const shown = interpolate(frame, [10, 68], [0, OUTPUT.length], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
    easing: Easing.out(Easing.quad),
  });
  return (
    <Shell>
      <Reveal delay={2} duration={16}>
        <div style={{ position: "absolute", left: 150, top: 104 }}>
          <Eyebrow>DETERMINISTIC / LOCAL / REPEATABLE</Eyebrow>
        </div>
      </Reveal>
      <Reveal
        delay={8}
        duration={18}
        style={{
          position: "absolute",
          left: 150,
          top: 420,
          width: 420,
          color: C.text,
          fontFamily: DISPLAY,
          fontSize: 58,
          letterSpacing: "-0.045em",
          lineHeight: 1.05,
        }}
      >
        Rehearse locally.
        <br />
        <span style={{ color: C.green }}>Keep evidence.</span>
      </Reveal>
      <div
        style={{
          position: "absolute",
          right: 150,
          top: 180,
          width: 1130,
          height: 740,
          border: "1px solid rgba(242,241,233,0.19)",
          borderRadius: 18,
          overflow: "hidden",
          background: "rgba(13,17,14,0.94)",
          boxShadow: "0 34px 110px rgba(0,0,0,0.46)",
          opacity: open,
          scale: 0.96 + open * 0.04,
          filter: blur((1 - open) * 8),
        }}
      >
        <div
          style={{
            height: 58,
            padding: "0 22px",
            display: "flex",
            alignItems: "center",
            gap: 8,
            background: C.panelTop,
            borderBottom: "1px solid rgba(242,241,233,0.11)",
            fontFamily: MONO,
            fontSize: 15,
            color: C.muted,
          }}
        >
          <span style={{ color: "#D98577" }}>●</span>
          <span style={{ color: "#E4C276" }}>●</span>
          <span style={{ color: C.green }}>●</span>
          <span style={{ marginLeft: 12 }}>runrail / replay</span>
        </div>
        <div
          style={{
            padding: "25px 30px",
            color: C.text,
            fontFamily: MONO,
            fontSize: 19,
            lineHeight: 1.76,
          }}
        >
          <div style={{ color: C.muted, marginBottom: 13 }}>
            $ runrail run --backend replay --cwd /tmp/runrail-launch-demo
            <br />
            <span style={{ paddingLeft: 20 }}>--no-session --json</span>
          </div>
          {OUTPUT.map((line, index) => {
            const opacity = interpolate(
              shown,
              [index, index + 0.82],
              [0.18, 1],
              {
                extrapolateLeft: "clamp",
                extrapolateRight: "clamp",
                easing: EASE,
              },
            );
            return (
              <div
                key={index}
                style={{
                  opacity,
                  color: line.includes('"status": "succeeded"') ? C.green : C.text,
                }}
              >
                {line}
              </div>
            );
          })}
          <div style={{ marginTop: 12, color: C.muted, fontSize: 15 }}>
            Excerpt from a successful local replay; session ID and cwd metadata omitted.
          </div>
        </div>
      </div>
    </Shell>
  );
};

const Close: React.FC = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const mark = spring({
    frame: frame - 3,
    fps,
    config: { damping: 17, stiffness: 150, mass: 0.7 },
  });
  return (
    <Shell image>
      <div
        style={{
          position: "absolute",
          left: 150,
          top: 340,
          display: "flex",
          alignItems: "center",
          gap: 28,
        }}
      >
        <Img
          src={staticFile("runrail-mark.png")}
          style={{
            width: 104,
            height: 104,
            objectFit: "contain",
            opacity: mark,
            scale: 0.84 + mark * 0.16,
            filter: blur((1 - mark) * 8),
          }}
        />
        <div>
          <Reveal delay={6} duration={15}>
            <div
              style={{
                color: C.text,
                fontFamily: DISPLAY,
                fontWeight: 700,
                fontSize: 78,
                letterSpacing: "-0.05em",
              }}
            >
              Runrail
            </div>
          </Reveal>
          <Reveal delay={12} duration={15}>
            <div
              style={{
                marginTop: 5,
                color: C.green,
                fontFamily: DISPLAY,
                fontSize: 31,
              }}
            >
              Agent work, kept on rails.
            </div>
          </Reveal>
          <Reveal delay={24} duration={14}>
            <div
              style={{
                marginTop: 25,
                color: C.muted,
                fontFamily: MONO,
                fontSize: 20,
              }}
            >
              github.com/TechDev009/runrail
            </div>
          </Reveal>
        </div>
      </div>
      <Reveal
        delay={22}
        duration={14}
        style={{
          position: "absolute",
          right: 150,
          top: 440,
          padding: "11px 17px",
          border: "1px solid rgba(183,244,125,0.36)",
          borderRadius: 999,
          color: C.green,
          fontFamily: MONO,
          fontSize: 16,
          letterSpacing: "0.08em",
        }}
      >
        RELEASE 0.2.0
      </Reveal>
    </Shell>
  );
};

export const RunrailComposition: React.FC = () => (
  <AbsoluteFill
    style={{ backgroundColor: C.bg, color: C.text, fontFamily: DISPLAY }}
  >
    <Sequence from={0} durationInFrames={90}>
      <Hook />
    </Sequence>
    <Sequence from={90} durationInFrames={120}>
      <ProductReveal />
    </Sequence>
    <Sequence from={210} durationInFrames={150}>
      <Backends />
    </Sequence>
    <Sequence from={360} durationInFrames={150}>
      <Providers />
    </Sequence>
    <Sequence from={510} durationInFrames={180}>
      <ControlLoop />
    </Sequence>
    <Sequence from={690} durationInFrames={120}>
      <Replay />
    </Sequence>
    <Sequence from={810} durationInFrames={90}>
      <Close />
    </Sequence>
  </AbsoluteFill>
);
