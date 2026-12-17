$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$utf8 = [Text.UTF8Encoding]::new($false, $true)
$reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), $utf8)
$request = ConvertFrom-Json -InputObject ($reader.ReadToEnd())
$reader.Dispose()
Add-Type -AssemblyName WindowsBase, UIAutomationTypes, UIAutomationClient

$hwnd = [IntPtr]::new([int]$request.hwnd)
$owner = $request.owner
$expected = $request.expected
$acting = $null -ne $expected
if ($acting -and ($null -eq $owner -or !$expected.enabled)) { throw 'Invalid target' }
$root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
$walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
$nodes = [Collections.Generic.List[object]]::new()
$seen = @{}
$target = $null
$clock = [Diagnostics.Stopwatch]::StartNew()

function Get-NodeId($element) {
    $rid = $element.GetRuntimeId()
    if (!$rid -or $rid.Length -gt 64) { throw 'Invalid runtime ID' }
    return '{0}:{1}:{2}' -f $element.Current.ProcessId, $hwnd, ($rid -join '.')
}

function Assert-Root {
    $live = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
    if ($live.Current.NativeWindowHandle -ne $request.hwnd -or $live.Current.ProcessId -ne $owner -or
        $live.Current.IsOffscreen -or $live.Current.IsPassword -or (Get-NodeId $live) -cne $rootId) {
        throw 'Window changed'
    }
}

function Test-Allowed($element, $isRoot) {
    $info = $element.Current
    if ($info.IsOffscreen -or $info.IsPassword) { return $false }
    if ($null -ne $owner) {
        if ($info.ProcessId -ne $owner) { return $false }
        if (!$isRoot -and $info.ControlType -eq [System.Windows.Automation.ControlType]::Window) { return $false }
    }
    return $true
}

function Read-Node($element, $id, $parent, $isRoot) {
    $info = $element.Current
    $rect = $info.BoundingRectangle
    if ((!$isRoot -and !$info.IsControlElement) -or $rect.IsEmpty -or $rect.Width -le 0 -or $rect.Height -le 0) { return }
    $x = [int][Math]::Floor($rect.Left)
    $y = [int][Math]::Floor($rect.Top)
    $w = [int]([Math]::Ceiling($rect.Right) - $x)
    $h = [int]([Math]::Ceiling($rect.Bottom) - $y)
    $name = [string]$info.Name
    if ($name.Length -gt 512) {
        if ($null -ne $owner) { return }
        $end = 512
        if ([char]::IsHighSurrogate($name[511])) { $end-- }
        $name = $name.Substring(0, $end)
    }
    return @{
        id = $id
        parent = $parent
        role = $info.ControlType.ProgrammaticName -replace '^ControlType\.', ''
        name = $name
        bounds = @($x, $y, $w, $h)
        enabled = $info.IsEnabled
        focused = $info.HasKeyboardFocus
        hit = $false
    }
}

function Assert-Match($node) {
    if ($null -eq $node -or !$node.enabled -or $node.id -cne $expected.id -or
        $node.parent -cne $expected.parent -or $node.role -cne $expected.role -or
        ![string]::Equals($node.name, $expected.name, [StringComparison]::Ordinal) -or
        ($node.bounds -join ',') -cne ($expected.bounds -join ',')) { throw 'Target changed' }
}

# Rebuild the visible parent chain immediately before dispatch.
function Assert-Target {
    $cursor = $target
    $parentId = $null
    $reached = $false
    for ($i = 0; $i -le 64 -and $null -ne $cursor; $i++) {
        $id = Get-NodeId $cursor
        $isRoot = $id -ceq $rootId
        if (!(Test-Allowed $cursor $isRoot)) { throw 'Invalid ancestry' }
        if ($i -gt 0 -and $null -eq $parentId) {
            $ancestor = Read-Node $cursor $id $null $isRoot
            if ($null -ne $ancestor) { $parentId = $id }
        }
        if ($isRoot) { $reached = $true; break }
        $cursor = $walker.GetParent($cursor)
    }
    if (!$reached) { throw 'Target outside window' }
    Assert-Root
    $id = Get-NodeId $target
    $isRoot = $id -ceq $rootId
    if (!(Test-Allowed $target $isRoot)) { throw 'Unavailable target' }
    Assert-Match (Read-Node $target $id $parentId $isRoot)
}

$rootId = Get-NodeId $root
if ($null -ne $owner) { Assert-Root }
$stack = [Collections.Stack]::new()
$stack.Push(@{ element = $root; parent = $null; depth = 0 })
$visits = 0
while ($stack.Count -and $visits -lt 1500 -and $clock.ElapsedMilliseconds -lt 4000) {
    $visits++
    $item = $stack.Pop()
    $element = $item.element
    $parent = $item.parent
    $isRoot = $item.depth -eq 0
    if (!$isRoot) {
        try {
            $next = $walker.GetNextSibling($element)
            if ($null -ne $next) {
                $stack.Push(@{ element = $next; parent = $parent; depth = $item.depth })
            }
        } catch { if ($acting) { throw } }
    }
    try {
        if (!(Test-Allowed $element $isRoot)) { continue }
        $id = Get-NodeId $element
        if ($seen.ContainsKey($id)) {
            if ($acting) { throw 'Ambiguous identity' }
            continue
        }
        $seen[$id] = $true
        $node = Read-Node $element $id $parent $isRoot
        if ($null -ne $node) {
            if ($acting) {
                if ($id -ceq $expected.id) {
                    Assert-Match $node
                    $target = $element
                }
            } else {
                $nodes.Add($node)
                if ($nodes.Count -ge 500) { break }
            }
            $parent = $id
        }
        if ($item.depth -lt 64 -or $acting) {
            $first = $walker.GetFirstChild($element)
            if ($null -ne $first) {
                if ($item.depth -ge 64) { throw 'Tree too deep' }
                $stack.Push(@{ element = $first; parent = $parent; depth = $item.depth + 1 })
            }
        }
    } catch {
        if ($acting -or $isRoot) { throw }
    }
}

if ($acting) {
    if ($stack.Count -or $null -eq $target) { throw 'Incomplete or missing target' }
    if ($null -eq $request.text) {
        $pattern = $target.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
        Assert-Target
        $pattern.Invoke()
    } else {
        if ($expected.role -cne 'Edit' -or $request.text -isnot [string]) { throw 'Not a plain edit' }
        $pattern = $target.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
        Assert-Target
        if ($target.Current.ControlType -ne [System.Windows.Automation.ControlType]::Edit -or
            $pattern.Current.IsReadOnly -or $target.Current.IsPassword) { throw 'Not editable' }
        $pattern.SetValue($request.text)
    }
} elseif ($null -ne $owner) {
    Assert-Root
} elseif ($null -ne $request.hit) {
    try {
        $point = [System.Windows.Point]::new($request.hit[0], $request.hit[1])
        $cursor = [System.Windows.Automation.AutomationElement]::FromPoint($point)
        $path = @{}
        for ($i = 0; $i -lt 96 -and $null -ne $cursor; $i++) {
            $path[(Get-NodeId $cursor)] = $true
            if ([System.Windows.Automation.Automation]::Compare($cursor, $root)) {
                foreach ($node in $nodes) { $node.hit = $path.ContainsKey($node.id) }
                break
            }
            $cursor = $walker.GetParent($cursor)
        }
    } catch { }
}
$json = if ($acting) { '[]' } else { ConvertTo-Json -InputObject ($nodes.ToArray()) -Depth 4 -Compress }
$bytes = $utf8.GetBytes($json)
$stdout = [Console]::OpenStandardOutput()
$stdout.Write($bytes, 0, $bytes.Length)
$stdout.Flush()
