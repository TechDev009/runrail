import { Composition } from "remotion";
import { RunrailComposition } from "./Composition";

export const RemotionRoot: React.FC = () => {
  return (
    <Composition
      id="RunrailLaunch"
      component={RunrailComposition}
      durationInFrames={900}
      fps={30}
      width={1920}
      height={1080}
    />
  );
};
