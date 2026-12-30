import sharp from "sharp";
import logo from "../../../docs/assets/determinalism-dark.svg?raw";

/** The picture that chats and social networks show next to a link. */
export async function GET() {
  const image = await sharp(Buffer.from(logo), { density: 144 }).resize({ width: 960 }).toBuffer();
  const png = await sharp({ create: { width: 1200, height: 630, channels: 3, background: "#061124" } })
    .composite([{ input: image }])
    .png()
    .toBuffer();
  return new Response(new Uint8Array(png), { headers: { "Content-Type": "image/png" } });
}
