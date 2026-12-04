// The production icon (the Binturong mark), as GitHub shows the Binturong app, whatever this build's channel.
import appIconUrl from "../../../../assets/prod/binturong-web-apple-touch-180.png";

export function T3AppIcon(props: { readonly className?: string }) {
  return <img src={appIconUrl} alt="" className={props.className} />;
}
