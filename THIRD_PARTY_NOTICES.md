Third-Party Notices

This application bundles and redistributes the following open-source software and models:

1. whisper.cpp & ggml (tag v1.9.6)
   - Repository: https://github.com/ggml-org/whisper.cpp
   - License: MIT License

2. miniaudio & stb_vorbis (bundled via whisper.cpp examples/common-whisper.cpp)
   - License: Public Domain / MIT-0

3. OpenAI Whisper GGML Weights (ggml-base-q5_1.bin)
   - Source: https://huggingface.co/ggerganov/whisper.cpp
   - License: MIT License

4. Silero VAD GGML Weights (ggml-silero-v6.2.0.bin)
   - Source: https://huggingface.co/ggml-org/whisper-vad
   - License: MIT License

5. Sample Audio Fixtures
   - fixtures/audio/jfk_en.wav: Copied from ggml-org/whisper.cpp samples/jfk.wav (public historical speech excerpt).
   - fixtures/audio/zh_sample.wav: AISHELL-1 utterance BAC009S0724W0121 copied from wenet-e2e/wenet test/resources (Apache-2.0 / AISHELL-1 open speech corpus).
