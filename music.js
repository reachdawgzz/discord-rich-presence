const {
  createAudioPlayer,
  createAudioResource,
  AudioPlayerStatus,
  NoSubscriberBehavior,
  StreamType
} = require('@discordjs/voice');
const { spawn } = require('child_process');
const youtubedl = require('yt-dlp-exec');
const ffmpegPath = require('ffmpeg-static');
const {
  attachAudioPlayer,
  getVoiceConnection,
  isVoiceReady
} = require('./voiceStay');

const player = createAudioPlayer({
  behaviors: {
    noSubscriber: NoSubscriberBehavior.Play
  }
});

attachAudioPlayer(player);

const queue = [];
let currentTrack = null;
let activeChannel = null;
let activeFfmpeg = null;
let playingSince = 0;

let loopMode = 'off';
let autoPlay = false;

function killActiveFfmpeg() {
  if (activeFfmpeg && !activeFfmpeg.killed) {
    activeFfmpeg.kill('SIGKILL');
    activeFfmpeg = null;
  }
}

function createToneFfmpegStream(seconds = 8) {
  killActiveFfmpeg();

  const ffmpeg = spawn(ffmpegPath, [
    '-f', 'lavfi',
    '-i', `sine=frequency=440:duration=${seconds}`,
    '-loglevel', 'warning',
    '-f', 's16le',
    '-ar', '48000',
    '-ac', '2',
    'pipe:1'
  ]);

  activeFfmpeg = ffmpeg;

  ffmpeg.stderr.on('data', (chunk) => {
    const msg = chunk.toString().trim();
    if (msg) console.error('[ffmpeg tone stderr]:', msg);
  });

  ffmpeg.on('error', (err) => {
    console.error('[ffmpeg tone spawn error]:', err);
  });

  return ffmpeg.stdout;
}

function createUrlFfmpegStream(inputUrl) {
  killActiveFfmpeg();

  const ffmpeg = spawn(ffmpegPath, [
    '-reconnect', '1',
    '-reconnect_streamed', '1',
    '-reconnect_delay_max', '5',
    '-user_agent', 'Mozilla/5.0',
    '-i', inputUrl,
    '-analyzeduration', '0',
    '-loglevel', 'warning',
    '-f', 's16le',
    '-ar', '48000',
    '-ac', '2',
    'pipe:1'
  ]);

  activeFfmpeg = ffmpeg;

  ffmpeg.stderr.on('data', (chunk) => {
    const msg = chunk.toString().trim();
    if (msg) console.error('[ffmpeg stderr]:', msg);
  });

  ffmpeg.on('error', (err) => {
    console.error('[ffmpeg spawn error]:', err);
  });

  ffmpeg.on('close', (code, signal) => {
    if (code && code !== 0 && signal !== 'SIGKILL') {
      console.error(`[ffmpeg exited]: code=${code} signal=${signal}`);
    }
  });

  return ffmpeg.stdout;
}

async function resolveSoundCloudUrl(target) {
  const output = await youtubedl(target, {
    getUrl: true,
    format: 'bestaudio/best',
    noPlaylist: true,
    quiet: true,
    noWarnings: true,
    noCheckCertificates: true
  });

  const lines = String(output)
    .trim()
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  const directUrl = lines.find((line) => line.startsWith('http'));
  if (!directUrl) {
    throw new Error('No playable SoundCloud stream URL returned.');
  }

  return directUrl;
}

async function playNext() {
  if (queue.length === 0) {
    currentTrack = null;
    killActiveFfmpeg();
    player.stop();
    return;
  }

  currentTrack = queue.shift();
  console.log(`[Music] Starting: ${currentTrack.title}`);

  try {
    const connection = getVoiceConnection();
    if (!connection) {
      throw new Error('Bot is not connected to voice channel 1409163859939557429.');
    }

    if (!isVoiceReady()) {
      console.log('[Music] Waiting for voice connection to become READY...');
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }

    let pcmStream;
    if (currentTrack.isToneTest) {
      pcmStream = createToneFfmpegStream(8);
    } else if (currentTrack.isDirectAudio) {
      pcmStream = createUrlFfmpegStream(currentTrack.url);
    } else {
      const target = currentTrack.url || `scsearch1:${currentTrack.searchQuery}`;
      const streamUrl = await resolveSoundCloudUrl(target);
      pcmStream = createUrlFfmpegStream(streamUrl);
    }

    const resource = createAudioResource(pcmStream, {
      inputType: StreamType.Raw,
      inlineVolume: true
    });

    resource.volume?.setVolume(1.0);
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

player.on(AudioPlayerStatus.Playing, () => {
  playingSince = Date.now();
  console.log('[AudioPlayer] State: PLAYING audio packets to VC');
});

player.on(AudioPlayerStatus.Idle, () => {
  const durationMs = playingSince ? Date.now() - playingSince : 0;
  playingSince = 0;
  console.log(`[AudioPlayer] State: IDLE (played for ${durationMs}ms)`);

  if (currentTrack && !currentTrack.isToneTest && durationMs < 1000) {
    console.warn(`[Music] Track "${currentTrack.title}" ended too fast (${durationMs}ms) — stream likely blocked or empty.`);
    if (activeChannel) {
      activeChannel.send(`Stream ended immediately for **${currentTrack.title}** (${durationMs}ms). Try a direct .mp3 link or \`testtone\`.`).catch(() => {});
    }
  } else if (currentTrack && !currentTrack.isToneTest && durationMs >= 1000) {
    if (loopMode === 'track') {
      queue.unshift({ ...currentTrack });
    } else if (loopMode === 'queue') {
      queue.push({ ...currentTrack });
    }
  }

  currentTrack = null;
  playNext();
});

player.on('error', (err) => {
  console.error('[AudioPlayer Error]:', err);
  if (activeChannel && currentTrack) {
    activeChannel.send(`Playback error on **${currentTrack.title}**: \`${err.message.slice(0, 180)}\``).catch(() => {});
  }
  currentTrack = null;
  playNext();
});

async function enqueueSong(query, requestedBy, textChannel = null) {
  if (textChannel) activeChannel = textChannel;
  const trimmed = query.trim();

  if (trimmed.toLowerCase() === 'testtone') {
    const track = {
      title: 'Test Audio Tone (440Hz)',
      url: null,
      searchQuery: 'testtone',
      requestedBy,
      isDirectAudio: false,
      isToneTest: true
    };
    queue.push(track);
    if (!currentTrack) await playNext();
    return track;
  }

  if (/^https?:\/\/.+\.(mp3|ogg|wav|m4a|flac)(\?.*)?$/i.test(trimmed)) {
    const track = {
      title: trimmed.split('/').pop().split('?')[0],
      url: trimmed,
      searchQuery: trimmed,
      requestedBy,
      isDirectAudio: true,
      isToneTest: false
    };
    queue.push(track);
    if (!currentTrack) await playNext();
    return track;
  }

  if (/^https?:\/\/(m\.|on\.)?soundcloud\.com\//i.test(trimmed)) {
    const track = {
      title: trimmed,
      url: trimmed,
      searchQuery: trimmed,
      requestedBy,
      isDirectAudio: false,
      isToneTest: false
    };
    queue.push(track);
    if (!currentTrack) await playNext();
    return track;
  }

  const track = {
    title: `SoundCloud: ${trimmed}`,
    url: null,
    searchQuery: trimmed,
    requestedBy,
    isDirectAudio: false,
    isToneTest: false
  };

  queue.push(track);
  if (!currentTrack) await playNext();
  return track;
}

function setLoopMode(mode) {
  const normalized = String(mode || '').toLowerCase();
  if (!['off', 'track', 'queue'].includes(normalized)) {
    throw new Error('Loop mode must be "off", "track", or "queue".');
  }
  loopMode = normalized;
  return loopMode;
}

function setAutoPlay(enabled) {
  autoPlay = Boolean(enabled);
  return autoPlay;
}

function skipSong() {
  if (!currentTrack) return null;
  const skipped = currentTrack.title;
  killActiveFfmpeg();
  currentTrack = null;
  player.stop(true);
  return skipped;
}

function stopMusic() {
  queue.length = 0;
  currentTrack = null;
  killActiveFfmpeg();
  player.stop(true);
}

function getQueueStatus() {
  return {
    current: currentTrack,
    upcoming: [...queue],
    loopMode,
    autoPlay
  };
}

module.exports = {
  enqueueSong,
  skipSong,
  stopMusic,
  getQueueStatus,
  setLoopMode,
  setAutoPlay
};
