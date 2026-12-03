const {
  createAudioPlayer,
  createAudioResource,
  AudioPlayerStatus,
  NoSubscriberBehavior,
  StreamType
} = require('@discordjs/voice');
const { spawn } = require('child_process');
const YouTube = require('youtube-sr').default;
const youtubedl = require('yt-dlp-exec');
const ffmpegPath = require('ffmpeg-static');
const { attachAudioPlayer, getVoiceConnection } = require('./voiceStay');

const player = createAudioPlayer({
  behaviors: {
    noSubscriber: NoSubscriberBehavior.Play
  }
});

attachAudioPlayer(player);

const queue = [];
let currentTrack = null;
let activeChannel = null;

function createFfmpegStream(inputUrl) {
  const ffmpeg = spawn(ffmpegPath, [
    '-reconnect', '1',
    '-reconnect_streamed', '1',
    '-reconnect_delay_max', '5',
    '-i', inputUrl,
    '-analyzeduration', '0',
    '-loglevel', '0',
    '-f', 's16le',
    '-ar', '48000',
    '-ac', '2',
    'pipe:1'
  ]);

  ffmpeg.stderr.on('data', () => {});
  return ffmpeg.stdout;
}

async function resolveAudioUrl(trackUrl) {
  const output = await youtubedl(trackUrl, {
    getUrl: true,
    format: 'bestaudio/best',
    noPlaylist: true,
    quiet: true,
    noWarnings: true
  });
  const directUrl = String(output).trim().split('\n')[0];
  if (!directUrl) throw new Error('yt-dlp returned an empty stream URL.');
  return directUrl;
}

async function playNext() {
  if (queue.length === 0) {
    currentTrack = null;
    player.stop();
    return;
  }

  currentTrack = queue.shift();

  try {
    const connection = getVoiceConnection();
    if (!connection) {
      throw new Error('Bot is not connected to the voice channel yet.');
    }

    const streamUrl = currentTrack.isDirectAudio
      ? currentTrack.url
      : await resolveAudioUrl(currentTrack.url);

    const pcmStream = createFfmpegStream(streamUrl);
    const resource = createAudioResource(pcmStream, {
      inputType: StreamType.Raw,
      inlineVolume: true
    });

    resource.volume?.setVolume(0.85);
    attachAudioPlayer(player);
    player.play(resource);

    if (activeChannel) {
      activeChannel.send(`Now playing: **${currentTrack.title}**`).catch(() => {});
    }
  } catch (err) {
    console.error('[Music Stream Error]:', err);
    if (activeChannel) {
      activeChannel.send(`Failed to play **${currentTrack.title}**: \`${err.message.slice(0, 180)}\``).catch(() => {});
    }
    currentTrack = null;
    await playNext();
  }
}

player.on(AudioPlayerStatus.Idle, () => {
  playNext();
});

player.on('error', (err) => {
  console.error('[AudioPlayer Error]:', err);
  playNext();
});

async function enqueueSong(query, requestedBy, textChannel = null) {
  if (textChannel) activeChannel = textChannel;
  const trimmed = query.trim();

  // 1. Direct MP3 / OGG / WAV / Discord attachment URL
  if (/^https?:\/\/.+\.(mp3|ogg|wav|m4a|flac)(\?.*)?$/i.test(trimmed)) {
    const track = {
      title: trimmed.split('/').pop().split('?')[0],
      url: trimmed,
      requestedBy,
      isDirectAudio: true
    };
    queue.push(track);
    if (!currentTrack) await playNext();
    return track;
  }

  // 2. Direct YouTube or SoundCloud URL
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    const track = {
      title: trimmed,
      url: trimmed,
      requestedBy,
      isDirectAudio: false
    };
    queue.push(track);
    if (!currentTrack) await playNext();
    return track;
  }

  // 3. Search YouTube by song name
  const video = await YouTube.searchOne(trimmed);
  if (!video || !video.url) {
    throw new Error('No song found for that search.');
  }

  const track = {
    title: video.title || trimmed,
    url: video.url,
    requestedBy,
    isDirectAudio: false
  };

  queue.push(track);
  if (!currentTrack) await playNext();
  return track;
}

function skipSong() {
  if (!currentTrack) return null;
  const skipped = currentTrack.title;
  player.stop(true);
  return skipped;
}

function stopMusic() {
  queue.length = 0;
  currentTrack = null;
  player.stop(true);
}

function getQueueStatus() {
  return {
    current: currentTrack,
    upcoming: [...queue]
  };
}

module.exports = { enqueueSong, skipSong, stopMusic, getQueueStatus };
