from __future__ import annotations

import abc
import functools
import json
import os
import re
import subprocess
import sys
import sysconfig
from typing import Iterable

from yt_dlp.extractor.youtube.pot.provider import (
    PoTokenProviderError,
    PoTokenProviderRejectedRequest,
    PoTokenRequest,
    PoTokenResponse,
    register_preference,
    register_provider,
)
from yt_dlp.extractor.youtube.pot.utils import get_webpo_content_binding
from yt_dlp.utils import Popen, int_or_none, shell_quote
from yt_dlp.utils.traversal import traverse_obj

from yt_dlp_plugins.extractor.getpot_bgutil import BgUtilPTPBase

_FALLBACK_PATHEXT = ('.COM', '.EXE', '.BAT', '.CMD')


# Copied from https://github.com/yt-dlp/yt-dlp/blob/74783ff0fa868813bbecce7f9ba6e1c964e4ca8d/yt_dlp/utils/_jsruntime.py#L16-L64
# NOTE: keep in sync with upstream
def _find_exe(basename: str) -> str:
    # Check in Python "scripts" path, e.g. for pipx-installed binaries
    binary = os.path.join(
        sysconfig.get_path('scripts'),
        basename + sysconfig.get_config_var('EXE'))
    if os.access(binary, os.F_OK | os.X_OK) and not os.path.isdir(binary):
        return binary

    if os.name != 'nt':
        return basename

    paths: list[str] = []

    # binary dir
    if getattr(sys, 'frozen', False):
        paths.append(os.path.dirname(sys.executable))
    # cwd
    paths.append(os.getcwd())
    # PATH items
    if path := os.environ.get('PATH'):
        paths.extend(filter(None, path.split(os.path.pathsep)))

    pathext = os.environ.get('PATHEXT')
    if pathext is None:
        exts = _FALLBACK_PATHEXT
    else:
        exts = tuple(ext for ext in pathext.split(os.pathsep) if ext)

    visited = set()
    for path in map(os.path.realpath, paths):
        normed = os.path.normcase(path)
        if normed in visited:
            continue
        visited.add(normed)

        for ext in exts:
            binary = os.path.join(path, f'{basename}{ext}')
            if os.access(binary, os.F_OK | os.X_OK) and not os.path.isdir(binary):
                return binary

    return basename


def _determine_runtime_path(path, basename):
    if not path:
        return _find_exe(basename)
    if os.path.isdir(path):
        return os.path.join(path, basename)
    return path


class BgUtilScriptPTPBase(BgUtilPTPBase, abc.ABC):
    @staticmethod
    def _jsrt_vsn_tup(v: str):
        return tuple(int_or_none(x, default=0) for x in v.split('.'))

    def __init_subclass__(cls):
        super().__init_subclass__()
        pref = cls._JSRT_PREF
        register_preference(cls)(lambda provider, request: pref)

    _SCRIPT_BASENAME: str
    _JSRT_NAME: str  # Name of the JS Runtime shown in logs
    _JSRT_EXEC: str  # Name of the executable, and the name used in yt-dlp
    _JSRT_VSN_REGEX: str
    _JSRT_MIN_VER: tuple[int, ...]
    _JSRT_PREF: int

    @abc.abstractmethod
    def _script_path_impl(self) -> str:
        raise NotImplementedError

    def _jsrt_args(self) -> Iterable[str]:
        return ()

    def _jsrt_envs(self) -> dict:
        return os.environ.copy()

    def _jsrt_path_impl(self) -> str | None:
        jsrt_path = _determine_runtime_path(
            traverse_obj(self.ie.get_param('js_runtimes'), (self._JSRT_EXEC, 'path')),
            self._JSRT_EXEC)

        try:
            output = self._run_and_strip(jsrt_path, '--version', timeout=5.0)
        except PoTokenProviderError as e:
            self.logger.debug(
                f'Failed to check {self._JSRT_NAME} version: {e}', once=True)
            return None

        if mobj := re.search(self._JSRT_VSN_REGEX, output):
            if self._jsrt_has_support(mobj.group(1)):
                return jsrt_path

        self.logger.debug(
            f'Failed to check {self._JSRT_NAME} version.'
            f'Version regex match failed. Process output:\n{output}', once=True)
        return None

    def _jsrt_has_support(self, v: str) -> bool:
        if self._jsrt_vsn_tup(v) >= self._JSRT_MIN_VER:
            self.logger.trace(f'{self._JSRT_NAME} version: {v}')
            return True
        else:
            min_vsn_str = '.'.join(map(str, self._JSRT_MIN_VER))
            self.logger.debug(
                f'{self._JSRT_NAME} version too low. '
                f'(got {v}, but at least {min_vsn_str} is required)', once=True)
            return False

    @functools.cached_property
    def _script_path(self) -> str:
        return self._script_path_impl()

    @functools.cached_property
    def _jsrt_path(self) -> str | None:
        return self._jsrt_path_impl()

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._check_script = functools.cache(self._check_script_impl)

    @functools.cached_property
    def _server_home(self) -> str:
        if path := self._script_path_provided():
            return path

        # default if no arg was passed
        default_home = self._resolve_script_path('~', 'bgutil-ytdlp-pot-provider', 'server')
        self.logger.debug(
            f'No server_home or script_path passed, defaulting to {default_home}', once=True)
        return default_home

    @functools.cached_property
    def _script_cache_dir(self) -> str:
        # don't use _HOMEDIR as the server is coded this way and accepts HOME and USERPROFILE regardless of the OS
        home_dir = os.getenv('HOME') or os.getenv('USERPROFILE')
        if (xdg_cache := os.getenv('XDG_CACHE_HOME')) is not None:
            return os.path.abspath(os.path.join(xdg_cache, 'bgutil-ytdlp-pot-provider'))
        elif home_dir:
            return os.path.abspath(os.path.join(home_dir, '.cache', 'bgutil-ytdlp-pot-provider'))
        else:
            return self._server_home

    def is_available(self) -> bool:
        return self._check_script(self._script_path)

    def _run_and_strip(self, *args: str, timeout: int | float | None = None, **kw) -> str:
        args_str = ' '.join(map(shell_quote, args))
        try:
            self.logger.debug(f'Executing command: {args_str}')
            output, _, returncode = Popen.run(
                args, env=self._jsrt_envs(), timeout=timeout, text=True,
                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, **kw)
            if returncode:
                raise subprocess.CalledProcessError(returncode, args, output=output)
            return output.strip()
        except subprocess.TimeoutExpired as e:
            raise PoTokenProviderError(
                f'Timeout expired running {args_str}. '
                f'The {self._JSRT_NAME} process did not finish in {e.timeout} seconds.'
                + f' Process stdout:\n{e.output}' if e.output else '')
        except subprocess.CalledProcessError as e:
            raise PoTokenProviderError(
                f'Error running {args_str}. '
                f'{self._JSRT_NAME} returned {e.returncode} exit status.'
                + f' Process stdout:\n{e.output}' if e.output else '')
        except FileNotFoundError as e:
            raise PoTokenProviderError(
                f'{self._JSRT_NAME} executable not found. Please ensure {self._JSRT_NAME} is '
                f'installed and available in PATH or passed to yt-dlp with --js-runtimes.',
                expected=True)
        except Exception as e:
            raise PoTokenProviderError(
                f'Error running {args_str} (caused by {e!r}).')

    def _check_script_impl(self, script_path) -> bool:
        if not os.path.isfile(script_path):
            self.logger.debug(
                f"Script path doesn't exist: {script_path}", once=True)
            return False
        if os.path.basename(script_path) != self._SCRIPT_BASENAME:
            self.logger.warning(
                f'The script path passed in the extractor argument '
                f'has a wrong base name, expected {self._SCRIPT_BASENAME}.', once=True)
            return False
        if not self._jsrt_path:
            return False
        try:
            stdout = self._run_and_strip(
                self._jsrt_path, *self._jsrt_args(), script_path, '--version',
                timeout=30.0)
        except PoTokenProviderError as e:
            self.logger.warning(f'Failed to check script version: {e}', once=True)
            return False
        else:
            self._check_version(stdout, name='script')
            return True

    def _real_request_pot(
        self,
        request: PoTokenRequest,
    ) -> PoTokenResponse:
        content_binding, _ = get_webpo_content_binding(request)
        if content_binding is None:
            raise PoTokenProviderRejectedRequest('Could not get WebPO content binding')

        command_args = [
            self._jsrt_path, *self._jsrt_args(), self._script_path,
            '-c', content_binding,
            '--innertube-context', json.dumps(request.innertube_context),
        ]
        if proxy := request.request_proxy:
            command_args.extend(['-p', proxy])
        if request.bypass_cache:
            command_args.append('--bypass-cache')
        if request.request_source_address:
            command_args.extend(
                ['--source-address', request.request_source_address])
        if request.request_verify_tls is False:
            command_args.append('--disable-tls-verification')

        # used for CI check
        self.logger.trace(
            f'Generating POT via script: {self._script_path}')
        self.logger.info(
            f'Generating a {request.context.value} PO Token for '
            f'{request.internal_client_name} client via bgutil script')

        stdout_lines = self._run_and_strip(*command_args, timeout=self._GETPOT_TIMEOUT).splitlines()
        if not stdout_lines:
            raise PoTokenProviderError('Script stdout is empty.')

        # The JSON response is always the last line
        json_resp = stdout_lines.pop()
        self.logger.trace(f'JSON response:\n{json_resp}')
        if stdout_extra := '\n'.join(stdout_lines):
            self.logger.debug(f'Script stdout:\n{stdout_extra}')

        try:
            script_data_resp = json.loads(json_resp)
        except json.JSONDecodeError as e:
            raise PoTokenProviderError(
                f'Error parsing JSON response from script (caused by {e!r}).')
        if pot := script_data_resp.get('poToken'):
            return PoTokenResponse(po_token=pot)
        raise PoTokenProviderError('The script did not respond with a poToken.')


@register_provider
class BgUtilScriptNodePTP(BgUtilScriptPTPBase):
    PROVIDER_NAME = 'bgutil:script-node'
    _SCRIPT_BASENAME = 'generate_once.js'
    _JSRT_NAME = 'Node.js'
    _JSRT_EXEC = 'node'
    _JSRT_VSN_REGEX = r'^v(\S+)'
    _JSRT_MIN_VER = (22, 0, 0)
    _JSRT_PREF = 10

    def _script_path_impl(self) -> str:
        return os.path.join(
            self._server_home, 'build', self._SCRIPT_BASENAME)


@register_provider
class BgUtilScriptDenoPTP(BgUtilScriptPTPBase):
    PROVIDER_NAME = 'bgutil:script-deno'
    _SCRIPT_BASENAME = 'generate_once.ts'
    _JSRT_NAME = 'Deno'
    _JSRT_EXEC = 'deno'
    _JSRT_VSN_REGEX = r'^deno (\S+)'
    _JSRT_MIN_VER = (2, 4, 3)
    _JSRT_PREF = 20

    def _script_path_impl(self) -> str:
        return os.path.join(
            self._server_home, 'src', self._SCRIPT_BASENAME)

    def _jsrt_args(self) -> Iterable[str]:
        def escpath(*strs: str):
            return ','.join(s.replace(',', ',,') for s in strs)
        node_mods_path = os.path.join(self._server_home, 'node_modules')
        return (
            'run', '--allow-env', '--allow-net',
            f'--allow-ffi={escpath(node_mods_path)}',
            f'--allow-write={escpath(self._script_cache_dir)}',
            f'--allow-read={escpath(self._script_cache_dir, node_mods_path)}',
        )

    def _jsrt_envs(self) -> dict:
        return {
            **os.environ,
            'DENO_NO_PROMPT': '1',
            'DENO_NO_UPDATE_CHECK': '1',
            'FORCE_COLOR': 'false',
        }


__all__ = [
    BgUtilScriptNodePTP.__name__,
    BgUtilScriptDenoPTP.__name__,
]
