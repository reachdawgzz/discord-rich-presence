const {
  joinVoiceChannel,
  VoiceConnectionStatus,
  entersState
} = require('@discordjs/voice');

const GUILD_ID = '907163834597376080';
const VOICE_CHANNEL_ID = '1409163859939557429';

let activeConnection = null;
let activePlayer = null;

function getVoiceConnection() {
  return activeConnection;
}

function attachAudioPlayer(player) {
  activePlayer = player;
  if (activeConnection && activePlayer) {
    activeConnection.subscribe(activePlayer);
  }
}

async function startVoiceStay(client) {
  const connect = async () => {
    try {
      const guild = await client.guilds.fetch(GUILD_ID);
      const connection = joinVoiceChannel({
        channelId: VOICE_CHANNEL_ID,
        guildId: guild.id,
        adapterCreator: guild.voiceAdapterCreator,
        selfDeaf: false,
        selfMute: false
      });

      activeConnection = connection;
      if (activePlayer) {
        connection.subscribe(activePlayer);
      }

      connection.on(VoiceConnectionStatus.Disconnected, async () => {
        try {
          await Promise.race([
            entersState(connection, VoiceConnectionStatus.Signalling, 5000),
            entersState(connection, VoiceConnectionStatus.Connecting, 5000)
          ]);
        } catch {
          connection.destroy();
          setTimeout(connect, 3000);
        }
      });

      console.log(`Connected to voice channel ${VOICE_CHANNEL_ID}`);
    } catch (err) {
      console.error('Voice connection failed, retrying in 5s:', err);
      setTimeout(connect, 5000);
    }
  };

  await connect();
}

module.exports = { startVoiceStay, getVoiceConnection, attachAudioPlayer };
