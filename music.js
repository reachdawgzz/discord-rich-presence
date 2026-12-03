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
    '-headers', 'Referer: https://www.youtube.com/\r\n',
    '-user_agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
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

async function runYtDlpGetUrl(target, extraArgs = {}) {
  const output = await youtubedl(target, {
    getUrl: true,
    format: 'bestaudio/best',
    noPlaylist: true,
    quiet: true,
    noWarnings: true,
    noCheckCertificates: true,
    ...extraArgs
  });

  const directUrl = String(output)
    .trim()
    .split('\n')
    .map(line => line.trim())
    .find(line => line.startsWith('http'));

  if (!directUrl) {
    throw new Error('No playable stream URL returned.');
  }

  return directUrl;
}

async function resolveAudioStream(track) {
  if (track.isToneTest) {
    return createToneFfmpegStream(8);
  }

  if (track.isDirectAudio) {
    return createUrlFfmpegStream(track.url);
  }

  if (track.url) {
    try {
      const ytUrl = await runYtDlpGetUrl(track.url, {
        extractorArgs: 'youtube:player_client=android,web'
      });
      return createUrlFfmpegStream(ytUrl);
    } catch (ytErr) {
      console.warn('[YouTube blocked/failed, trying SoundCloud fallback]:', ytErr.message);
    }
  }

  const searchQuery = track.searchQuery || track.title;
  const scUrl = await runYtDlpGetUrl(`scsearch1:${searchQuery}`);
  return createUrlFfmpegStream(scUrl);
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
      await new Promise(resolve => setTimeout(resolve, 1000));
    }

    const pcmStream = await resolveAudioStream(currentTrack);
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
      activeChannel.send(`Failed to play **${currentTrack.title}**: \`${err.message.slice(0, 200)}\``).catch(() => {});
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
  playNext();
});

player.on('error', (err) => {
  console.error('[AudioPlayer Error]:', err);
  if (activeChannel && currentTrack) {
    activeChannel.send(`Playback error on **${currentTrack.title}**: \`${err.message.slice(0, 180)}\``).catch(() => {});
  }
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

  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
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

  let video = null;
  try {
    video = await YouTube.searchOne(trimmed);
  } catch {
    video = null;
  }

  const track = {
    title: video?.title || trimmed,
    url: video?.url || null,
    searchQuery: trimmed,
    requestedBy,
    isDirectAudio: false,
    isToneTest: false
  };

  queue.push(track);
  if (!currentTrack) await playNext();
  return track;
}

function skipSong() {
  if (!currentTrack) return null;
  const skipped = currentTrack.title;
  killActiveFfmpeg();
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
    upcoming: [...queue]
  };
}

module.exports = { enqueueSong, skipSong, stopMusic, getQueueStatus };
